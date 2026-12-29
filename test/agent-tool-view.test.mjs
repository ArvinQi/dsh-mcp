import assert from "node:assert/strict";
import test from "node:test";
import { installAgentToolView } from "../lib/agent-tool-view.js";

/**
 * Minimal stand-in for the DSH 0.3.0 seams this module uses: `ctx.on` keeps the
 * registered handlers so a test can dispatch like the core does, and
 * `tools.restrict` records the deny lists it receives.
 */
function makeCtx() {
	const listeners = new Map();
	const restrictions = [];
	const tools = {
		names: () => ({ known: new Set(["read_file", "mcp__srv__tool"]), restrictable: new Set(["read_file", "mcp__srv__tool"]) }),
		restrict(filter) {
			restrictions.push(filter);
			return () => {};
		}
	};
	const ctx = {
		tools,
		logger: { warn() {}, info() {}, error() {} },
		on(event, handler) {
			listeners.set(event, handler);
			return () => listeners.delete(event);
		},
		plugin() { return { ctx: { tools }, dispose() {} }; },
		effect() {}
	};
	return { ctx, listeners, restrictions };
}

const agent = { id: "agent-1" };

test("agent/pre-step continues the waterfall instead of vetoing it", () => {
	const { ctx, listeners, restrictions } = makeCtx();
	installAgentToolView(ctx, { admits: () => true, createScope: () => ({ ctx: { tools: ctx.tools }, dispose() {} }) });

	const decision = { kind: "enter", messages: [{ role: "user" }] };
	let innerCalls = 0;
	const result = listeners.get("agent/pre-step")({ agent }, () => {
		innerCalls += 1;
		return decision;
	});

	assert.equal(innerCalls, 1, "the rest of the chain must run");
	assert.equal(result, decision, "the step decision must reach the loop unchanged");
	assert.equal(restrictions.length, 1, "the view is still installed before the chain continues");
	assert.deepEqual(restrictions[0].deny, [], "everything admitted -> nothing denied");
});

test("a failing scope factory does not break the step decision", () => {
	const { ctx, listeners } = makeCtx();
	const view = installAgentToolView(ctx, {
		admits: () => true,
		createScope: () => {
			throw new TypeError("Cannot read properties of undefined (reading 'kind')");
		}
	});

	const decision = { kind: "enter", messages: [] };
	const result = listeners.get("agent/pre-step")({ agent }, () => decision);

	assert.equal(result, decision, "a broken view must never take the turn down");
	assert.equal(view.stats().agents, 0);
	assert.match(view.stats().lastError, /reading 'kind'/);
});

test("agent/created installs a view for the new agent", () => {
	const { ctx, listeners, restrictions } = makeCtx();
	installAgentToolView(ctx, { admits: () => true, createScope: () => ({ ctx: { tools: ctx.tools }, dispose() {} }) });

	assert.equal(listeners.get("agent/created")({ agent }), undefined, "a serial listener must not bail the chain");
	assert.equal(restrictions.length, 1);
});

test("a Cordis scope context without tools in its fiber inject reads tools via ctx.get", () => {
	const { ctx, listeners, restrictions } = makeCtx();
	const cordisScopedCtx = {
		get(name) { return name === "tools" ? ctx.tools : void 0; },
		get tools() { throw new Error('cannot get property "tools" without inject'); }
	};
	const view = installAgentToolView(ctx, {
		admits: () => false,
		createScope: () => ({ ctx: cordisScopedCtx, dispose() {} })
	});

	listeners.get("agent/created")({ agent });
	assert.equal(view.stats().lastError, undefined, "ctx.get must bypass the fiber inject proxy");
	assert.equal(restrictions.length, 1);
	assert.deepEqual(restrictions[0].deny, ["mcp__srv__tool"]);
});

/**
 * A core whose `restrict` records both the install and the lift, so a test can
 * assert the order the view manager uses.
 */
function makeOrderedCtx({ failing = false } = {}) {
	const events = [];
	const listeners = new Map();
	const restrictable = new Set(["read_file", "mcp__srv__tool", "mcp__other__tool"]);
	const tools = {
		names: () => ({ known: restrictable, restrictable }),
		restrict(filter) {
			if (failing) throw new Error("cannot restrict an unknown tool mcp__gone__tool");
			const key = filter.deny.join(",");
			events.push("restrict:" + key);
			return () => events.push("lift:" + key);
		}
	};
	const ctx = {
		tools,
		logger: { warn() {}, info() {}, error() {} },
		on(event, handler) {
			listeners.set(event, handler);
			return () => listeners.delete(event);
		},
		effect() {}
	};
	const scopes = { created: 0, disposed: 0 };
	const createScope = () => {
		scopes.created += 1;
		return { ctx: { tools }, dispose() { scopes.disposed += 1; } };
	};
	return { ctx, listeners, events, scopes, createScope };
}

test("a widening change lifts the previous restriction before reinstalling", () => {
	const { ctx, listeners, events, createScope } = makeOrderedCtx();
	let admitted = new Set(["mcp__srv__tool"]);
	installAgentToolView(ctx, { admits: (name) => admitted.has(name), createScope });

	const step = () => listeners.get("agent/pre-step")({ agent }, () => ({ kind: "enter" }));
	step();
	admitted = new Set(["mcp__srv__tool", "mcp__other__tool"]);
	step();

	assert.deepEqual(events, [
		"restrict:mcp__other__tool",
		"lift:mcp__other__tool",
		"restrict:"
	]);
});

test("a rejected reinstall is not counted as a live restriction", () => {
	const { ctx, listeners, createScope } = makeOrderedCtx({ failing: true });
	const view = installAgentToolView(ctx, { admits: () => false, createScope });

	const decision = { kind: "enter" };
	assert.equal(listeners.get("agent/pre-step")({ agent }, () => decision), decision);
	assert.equal(view.stats().allowed, 0, "nothing is in force, so nothing may be reported");
	assert.match(view.stats().lastError, /cannot restrict an unknown tool/);
});

test("issue #35: a scope that cannot see preset-scope tools must not mask them", () => {
	// On 0.3.0-rc.2, `tools.names().restrictable` from an Agent scope lists only
	// host-level tools — bash/read/write/web_* are missing. An allow whitelist
	// built from it masked every preset tool. A deny list can only name MCP
	// tools, so the preset layer is untouchable.
	const listeners = new Map();
	const events = [];
	const restrictable = new Set(["load_workspace_dependencies", "mcp_tool_search", "mcp__srv__tool"]);
	const tools = {
		names: () => ({ known: restrictable, restrictable }),
		restrict(filter) {
			events.push("restrict:" + filter.deny.join(","));
			return () => {};
		}
	};
	const ctx = {
		tools,
		logger: { warn() {}, info() {}, error() {} },
		on(event, handler) { listeners.set(event, handler); return () => listeners.delete(event); },
		effect() {}
	};
	installAgentToolView(ctx, {
		admits: () => false,
		mcpToolNames: () => ["mcp__srv__tool", "mcp__other__tool"],
		createScope: () => ({ ctx: { tools }, dispose() {} })
	});
	listeners.get("agent/pre-step")({ agent }, () => ({ kind: "enter" }));

	const deny = events[0].slice("restrict:".length).split(",");
	assert.deepEqual(deny, ["mcp__other__tool", "mcp__srv__tool"], "only MCP names can be denied");
	for (const name of ["bash", "read", "write", "edit", "glob", "grep", "web_search", "web_fetch", "load_workspace_dependencies", "mcp_tool_search"]) {
		assert.equal(deny.includes(name), false, name + " must never be masked");
	}
});

test("dispose lifts every restriction and releases each scope", () => {
	const { ctx, listeners, events, scopes, createScope } = makeOrderedCtx();
	const view = installAgentToolView(ctx, { admits: () => true, createScope });
	listeners.get("agent/pre-step")({ agent }, () => ({ kind: "enter" }));
	listeners.get("agent/pre-step")({ agent: { id: "agent-2" } }, () => ({ kind: "enter" }));

	view.dispose();

	assert.equal(scopes.created, 2);
	assert.equal(scopes.disposed, 2);
	assert.equal(events.filter((event) => event.startsWith("lift:")).length, 2, "one lift per Agent, no double release");
	assert.equal(view.stats().agents, 0);
});

test("admits sees a tool-execution-shaped context so the Session scope row applies", () => {
	const { ctx, listeners, createScope } = makeOrderedCtx();
	const seen = [];
	installAgentToolView(ctx, {
		admits: (name, context) => {
			seen.push(context);
			return true;
		},
		createScope
	});
	listeners.get("agent/pre-step")({ agent }, () => ({ kind: "enter" }));

	assert.equal(seen.length, 2, "one call per MCP tool the scope can restrict");
	for (const context of seen) assert.equal(context.agent, agent, "the Agent must arrive under .agent");
});

test("a session event refreshes the view before the next step captures its list", () => {
	const { ctx, listeners, events, createScope } = makeOrderedCtx();
	let hot = new Set();
	installAgentToolView(ctx, { admits: (name) => hot.has(name), createScope });
	listeners.get("agent/pre-step")({ agent }, () => ({ kind: "enter" }));

	hot = new Set(["mcp__srv__tool"]);
	listeners.get("session/event")({}, { type: "tool/result" });

	assert.equal(events.at(-1), "restrict:mcp__other__tool");
});

test("a refresh with nothing changed leaves the registry alone", () => {
	const { ctx, listeners, events, createScope } = makeOrderedCtx();
	installAgentToolView(ctx, { admits: () => true, createScope });
	listeners.get("agent/created")({ agent });
	for (let i = 0; i < 5; i += 1) listeners.get("session/event")({}, { type: "assistant/message" });

	assert.equal(events.length, 1, "one install, no churn");
});
