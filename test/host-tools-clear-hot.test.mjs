/**
 * Behaviour of the "clear hot tools" endpoint against a real service instance.
 *
 * This is the half a static check cannot prove: the hot set is a live Map and
 * the same-query guard is a live closure, so "cleared" has to mean both are
 * empty afterwards — otherwise the next identical `mcp_tool_search` answers
 * "you already asked" for 180s and the clear looks broken.
 *
 * Requires the DSH module closure (`@deepseek-ai/*`), so `scripts/test.mjs`
 * skips this file where no DSH installation is in reach (CI).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { McpManagerService } from "../lib/index.js";

/** A service instance: the constructor needs a Cordis context and Config only. */
function makeService() {
	return new McpManagerService(new Context(), {
		probeTimeoutMs: 15000,
		allowBrowserOnMount: true,
		placement: "sidebar",
	});
}

test("toolsClearHot empties the hot set and the same-query guard", async () => {
	const service = makeService();
	service.hotTools.set("mcp__alpha__read", 1);
	service.hotTools.set("mcp__beta__write", 2);
	service.searchGuard.repeat("ssh list servers");

	const outcome = await service.toolsClearHot();
	assert.deepEqual(outcome, { ok: true, cleared: 2, hotSize: 0 }, "the page reports how many were dropped");
	assert.equal(service.hotTools.size, 0);
	assert.equal(
		service.searchGuard.size(),
		0,
		"keeping the guard would short-circuit the first re-search after a clear",
	);
});

test("a second clear is a no-op, not an error", async () => {
	const service = makeService();
	await service.toolsClearHot();
	assert.deepEqual(await service.toolsClearHot(), { ok: true, cleared: 0, hotSize: 0 });
});

test("clearing hot tools leaves per-tool switches and pins alone", async () => {
	const service = makeService();
	service.toolSwitches.set("mcp__alpha__read", false);
	service.pinned.add("mcp__alpha__pinned");
	service.hotTools.set("mcp__alpha__read", 1);

	await service.toolsClearHot();

	assert.equal(service.toolSwitches.get("mcp__alpha__read"), false, "a disabled tool stays disabled");
	assert.ok(service.pinned.has("mcp__alpha__pinned"), "pins are resident on purpose, not hot");
});
