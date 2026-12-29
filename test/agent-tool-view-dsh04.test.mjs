/**
 * Integration test of `installAgentToolView` against DSH 0.4's real `ToolsService`
 * and `@deepseek-ai/dsh-scope`'s real `createScope`.
 *
 * Plain `npm test` from a checkout without DSH module resolution skips these
 * tests (same pattern as `bundle-manifest.test.mjs`). Run with DSH's module
 * closure on the resolve path to execute them against the installed runtime.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { installAgentToolView, supportsAgentRestriction } from "../lib/agent-tool-view.js";
import { installAdmissionGate } from "../lib/tool-admission.js";

let Context;
let ToolsService;
let createScope;
let closureError;
try {
	({ Context } = await import("@deepseek-ai/cordis"));
	({ default: ToolsService } = await import("@deepseek-ai/dsh-tools"));
	({ createScope } = await import("@deepseek-ai/dsh-scope"));
} catch (error) {
	closureError = error;
}

const skipIfUnavailable = (context) => {
	if (closureError || typeof Context !== "function" || typeof ToolsService !== "function" || typeof createScope !== "function") {
		context.skip(`DSH module closure unavailable (${closureError?.message ?? "missing export"})`);
		return true;
	}
	return false;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function toolDef(name) {
	return {
		name,
		description: `Fake ${name}`,
		parameters: { type: "object", properties: {}, additionalProperties: false },
		output: { schema: { type: "object" }, render: () => [{ type: "text", text: "ok" }] },
		execute: async () => ({})
	};
}

/** Boot a real Cordis root + real ToolsService with one native-style root registry. */
async function makeRuntime() {
	const root = new Context();
	root.provide("systemPrompt", {
		tools() {},
		section() { return () => {}; },
		getSectionOrder() { return 100; }
	});
	await root.plugin(ToolsService);
	let registrations;
	const rootRegistry = {
		include(source) { registrations = source; return () => { if (registrations === source) registrations = void 0; }; },
		get(name, scope) { return registrations?.get(name, scope); },
		getAll(scope) { return registrations ? [...registrations.getAll(scope)] : []; }
	};
	await root.tools.setRoot(rootRegistry);
	for (const name of ["mcp__srv__a", "mcp__srv__b", "bash", "read"]) root.tools.register(toolDef(name));
	return root;
}

test("DSH 0.4 exposes the Agent restriction seam and not the legacy resolve() gate", async (context) => {
	if (skipIfUnavailable(context)) return;
	const root = await makeRuntime();
	try {
		assert.equal(supportsAgentRestriction(root), true);
		assert.equal(installAdmissionGate(root.tools, () => true), undefined);
	} finally {
		await root.fiber.dispose();
	}
});

test("per-Agent MCP restrictions hide, hot-reveal on session/event, and never mask core tools", async (context) => {
	if (skipIfUnavailable(context)) return;
	const root = await makeRuntime();
	const agentA = { id: "session-a" };
	const agentB = { id: "session-b" };
	// Simulate search mode (b hidden until hot) and a session scope on agentB (only srv tools allowed by switch).
	const hot = new Set();
	const view = installAgentToolView(root, {
		admits: (name, context) => {
			// `context.agent` must be the Agent itself (so `context.agent.id` is the Session id).
			assert.equal(context.agent?.id === agentA.id || context.agent?.id === agentB.id, true);
			if (name === "mcp__srv__b" && context.agent === agentB) return false; // /mcp only-style scope on B
			return hot.has(name) || name !== "mcp__srv__b";
		},
		mcpToolNames: () => ["mcp__srv__a", "mcp__srv__b"],
		createScope
	});
	try {
		root.emit("agent/created", { agent: agentA });
		root.emit("agent/created", { agent: agentB });
		assert.equal(view.stats().lastError, void 0, "scope view must apply without inject errors");
		assert.equal(view.stats().agents, 2);
		assert.equal(view.stats().allowed, 2);

		assert.deepEqual(root.tools.getAll(agentA).map((t) => t.name).sort(), ["bash", "mcp__srv__a", "read"]);
		assert.deepEqual(root.tools.getAll(agentB).map((t) => t.name).sort(), ["bash", "mcp__srv__a", "read"]);
		// Global/unscoped view is untouched, so mcp_tool_search can still find b.
		assert.deepEqual(root.tools.getAll().map((t) => t.name).sort(), ["bash", "mcp__srv__a", "mcp__srv__b", "read"]);

		// Search in step N records b hot; session/event refresh makes it callable before step N+1 captures.
		hot.add("mcp__srv__b");
		root.emit("session/event", { id: "session-a" }, { type: "tool/result" });
		assert.deepEqual(root.tools.getAll(agentA).map((t) => t.name).sort(), ["bash", "mcp__srv__a", "mcp__srv__b", "read"]);
		assert.deepEqual(root.tools.getAll(agentB).map((t) => t.name).sort(), ["bash", "mcp__srv__a", "read"], "per-Agent session scope still hides b for agentB");

		root.emit("agent/disposed", { agent: agentA });
		await sleep(20);
		assert.equal(view.stats().agents, 1);
	} finally {
		view.dispose();
		await sleep(20);
		await root.fiber.dispose();
	}
});
