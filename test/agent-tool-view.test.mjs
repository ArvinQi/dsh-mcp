import assert from "node:assert/strict";
import test from "node:test";
import { installAgentToolView } from "../lib/agent-tool-view.js";

/**
 * Minimal stand-in for the DSH 0.3.0 seams this module uses: `ctx.on` keeps the
 * registered handlers so a test can dispatch like the core does, and
 * `tools.restrict` records the allow lists it receives.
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
		plugin() {
			return { ctx: { tools }, dispose() {} };
		},
		effect() {},
	};
	return { ctx, listeners, restrictions };
}

const agent = { id: "agent-1" };

test("agent/pre-step continues the waterfall instead of vetoing it", () => {
	// Regression: the tool view registered a plain listener on a waterfall event.
	// It never called `next()`, so its `undefined` return replaced the loop's
	// `{ kind: "enter" }` decision and every turn failed on `decision.kind`.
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
	assert.deepEqual(restrictions[0].allow, ["read_file", "mcp__srv__tool"]);
});

test("a failing scope factory does not break the step decision", () => {
	const { ctx, listeners } = makeCtx();
	const view = installAgentToolView(ctx, {
		admits: () => true,
		createScope: () => {
			throw new TypeError("Cannot read properties of undefined (reading 'kind')");
		},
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

/**
 * A core whose `restrict` records both the install and the lift, so a test can
 * assert the order the view manager uses.
 */
function makeOrderedCtx({ failing = false } = {}) {
  const events = [];
  const listeners = new Map();
  const restrictable = new Set([
    "read_file",
    "mcp__srv__tool",
    "mcp__other__tool",
  ]);
  const tools = {
    names: () => ({ known: restrictable, restrictable }),
    restrict(filter) {
      if (failing) throw new Error("cannot name unknown inherited tool mcp__gone__tool");
      const key = filter.allow.join(",");
      events.push("restrict:" + key);
      return () => events.push("lift:" + key);
    },
  };
  const ctx = {
    tools,
    logger: { warn() {}, info() {}, error() {} },
    on(event, handler) {
      listeners.set(event, handler);
      return () => listeners.delete(event);
    },
    effect() {},
  };
  const scopes = { created: 0, disposed: 0 };
  const createScope = () => {
    scopes.created += 1;
    return { ctx: { tools }, dispose() { scopes.disposed += 1; } };
  };
  return { ctx, listeners, events, scopes, createScope };
}

test("a widening change lifts the previous restriction before reinstalling", () => {
  // Restrictions intersect, so a stale one would make /mcp only -> wider
  // unrecoverable: the second allow list could never take effect.
  const { ctx, listeners, events, createScope } = makeOrderedCtx();
  let admitted = new Set(["mcp__srv__tool"]);
  installAgentToolView(ctx, { admits: (name) => admitted.has(name), createScope });

  const step = () => listeners.get("agent/pre-step")({ agent }, () => ({ kind: "enter" }));
  step();
  admitted = new Set(["mcp__srv__tool", "mcp__other__tool"]);
  step();

  assert.deepEqual(events, [
    "restrict:read_file,mcp__srv__tool",
    "lift:read_file,mcp__srv__tool",
    "restrict:read_file,mcp__srv__tool,mcp__other__tool",
  ]);
});

test("a rejected reinstall is not counted as a live restriction", () => {
  const { ctx, listeners, createScope } = makeOrderedCtx({ failing: true });
  const view = installAgentToolView(ctx, { admits: () => true, createScope });

  const decision = { kind: "enter" };
  assert.equal(listeners.get("agent/pre-step")({ agent }, () => decision), decision);
  assert.equal(view.stats().allowed, 0, "nothing is in force, so nothing may be reported");
  assert.match(view.stats().lastError, /unknown inherited tool/);
});

test("non-MCP tools stay in the allow list even when no MCP tool is admitted", () => {
  const { ctx, listeners, events, createScope } = makeOrderedCtx();
  installAgentToolView(ctx, { admits: () => false, createScope });
  listeners.get("agent/pre-step")({ agent }, () => ({ kind: "enter" }));
  assert.deepEqual(events, ["restrict:read_file"], "only the MCP names may be dropped");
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
  // `/mcp only` is keyed by `context.agent.id`; passing the bare Agent made the
  // lookup miss and the Session scope silently did nothing on 0.3.0.
  const { ctx, listeners, createScope } = makeOrderedCtx();
  const seen = [];
  installAgentToolView(ctx, {
    admits: (name, context) => {
      seen.push(context);
      return true;
    },
    createScope,
  });
  listeners.get("agent/pre-step")({ agent }, () => ({ kind: "enter" }));

  assert.equal(seen.length, 2, "one call per restrictable MCP tool");
  for (const context of seen) assert.equal(context.agent, agent, "the Agent must arrive under .agent");
});

test("a session event refreshes the view before the next step captures its list", () => {
  // Regression: refreshing only in `agent/pre-step` put a freshly searched tool
  // into the step *after* the next one (capture happens before the waterfall),
  // so `mcp_tool_search` no longer meant "call it on the next step".
  const { ctx, listeners, events, createScope } = makeOrderedCtx();
  let hot = new Set(["mcp__srv__tool"]);
  installAgentToolView(ctx, { admits: (name) => hot.has(name), createScope });
  listeners.get("agent/pre-step")({ agent }, () => ({ kind: "enter" }));

  hot = new Set(["mcp__srv__tool", "mcp__other__tool"]);
  listeners.get("session/event")({}, { type: "tool/result" });

  assert.equal(events.at(-1), "restrict:read_file,mcp__srv__tool,mcp__other__tool");
});

test("a refresh with nothing changed leaves the registry alone", () => {
  const { ctx, listeners, events, createScope } = makeOrderedCtx();
  installAgentToolView(ctx, { admits: () => true, createScope });
  listeners.get("agent/created")({ agent });
  for (let i = 0; i < 5; i += 1) listeners.get("session/event")({}, { type: "assistant/message" });

  assert.equal(events.length, 1, "one install, no churn");
});
