/**
 * Header rules for OAuth servers.
 *
 * The regression: the MCP SDK spreads `requestInit.headers` over the OAuth
 * `Authorization` it just wrote, so a manually configured `Authorization`
 * header silently shadows the provider's (refreshed) token. A server that
 * carried a stale `Bearer` therefore could never mount — every request stayed
 * 401 and the authorization flow looped (reported on trip-test).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { withoutAuthorization } from "../lib/mcp-headers.js";

test("a manual Authorization header is dropped in any casing", () => {
	const kept = withoutAuthorization({
		Authorization: "Bearer stale",
		authorization: "Bearer also-stale",
		"AUTHORIZATION": "Bearer still-stale",
		"x-bbzai-mcp-token": "ADA_TOKEN"
	});
	assert.deepEqual(kept, { "x-bbzai-mcp-token": "ADA_TOKEN" });
});

test("other headers and the input map are left untouched", () => {
	const input = { "x-bbzai-mcp-token": "ADA_TOKEN", "X-Octop-Agent-Id": "Z026BY" };
	const kept = withoutAuthorization(input);
	assert.deepEqual(kept, input);
	assert.notEqual(kept, input, "a new map is returned, so callers cannot mutate the config");
});

test("an empty or missing header map is tolerated", () => {
	assert.deepEqual(withoutAuthorization({}), {});
	assert.deepEqual(withoutAuthorization(undefined), {});
});
