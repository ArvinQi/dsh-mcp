import assert from "node:assert/strict";
import test from "node:test";
import { en, hostLocale, hostText, zh } from "../lib/host-locales.js";

/** A Host ctx whose settings service answers the locale section. */
function ctxWith(preference) {
	return {
		get(name) {
			return name === "settings"
				? { get(ns) { return ns === "locale" ? { preference } : void 0; } }
				: void 0;
		}
	};
}

const zhCtx = ctxWith("zh");
const enCtx = ctxWith("en");
const bareCtx = { get() { return void 0; } };

test("zh and en dictionaries cover the same keys", () => {
	const zhKeys = Object.keys(zh).sort();
	const enKeys = Object.keys(en).sort();
	assert.deepEqual(enKeys, zhKeys, "every host copy key must exist in both dictionaries");
	assert.ok(zhKeys.length >= 13, "host copy table must keep its full key set");
});

test("hostLocale resolves the DSH locale preference", () => {
	assert.equal(hostLocale(zhCtx), "zh");
	assert.equal(hostLocale(enCtx), "en");
	assert.equal(hostLocale(bareCtx), "zh", "no settings service falls back to zh");
});

test("hostText renders the localized copy for the current locale", () => {
	assert.match(hostText(zhCtx, "toolSearchDesc"), /检索当前启用的 MCP 工具/);
	assert.match(hostText(enCtx, "toolSearchDesc"), /Search the enabled MCP tools/);
	assert.match(hostText(bareCtx, "toolSearchDesc"), /检索当前启用的 MCP 工具/, "unresolvable locale keeps zh");
});

test("hostText substitutes {placeholders}", () => {
	assert.equal(hostText(enCtx, "oauthToolFallback", { serverName: "octop-memory-prod" }),
		'Server "octop-memory-prod" requires OAuth authorization: edit the server in Settings → MCP and click "Test connection" to complete authorization');
	assert.match(hostText(zhCtx, "toolControlPrompt", { servers: "a, b" }), /当前可用 MCP 服务器：a, b。/);
});

test("unknown keys fall back to the zh template verbatim", () => {
	assert.equal(hostText(enCtx, "doesNotExist"), "");
	assert.equal(hostText(zhCtx, "doesNotExist"), "");
});

/** DSH 0.4 `settings` is SettingsForms: describe() projects form values, no .get(). */
function ctxWithForms(ns, value) {
	return {
		get(name) {
			return name === "settings"
				? { describe(opts) { return [{ ns, value }, { ns: "other", value: { preference: "en" } }]; } }
				: void 0;
		}
	};
}

test("hostLocale reads the locale settings form on DSH 0.4 (settings.describe)", () => {
	assert.equal(hostLocale(ctxWithForms("locale", { preference: "en" })), "en");
	assert.equal(hostLocale(ctxWithForms("locale", { preference: "zh" })), "zh");
	assert.equal(hostLocale(ctxWithForms("include:locale", { preference: "en" })), "en");
	assert.match(hostText(ctxWithForms("locale", { preference: "en" }), "toolSearchDesc"), /Search the enabled MCP tools/);
});

test("hostLocale falls back to zh when the 0.4 form read fails or has no locale entry", () => {
	const bareForms = { get(name) { return name === "settings" ? { describe() { return []; } } : void 0; } };
	assert.equal(hostLocale(bareForms), "zh");
	const noPreference = { get(name) { return name === "settings" ? { describe() { return [{ ns: "locale", value: {} }]; } } : void 0; } };
	assert.equal(hostLocale(noPreference), "zh");
	const throwing = { get(name) { return name === "settings" ? { describe() { throw new Error("detached"); } } : void 0; } };
	assert.equal(hostLocale(throwing), "zh");
	assert.equal(hostLocale(ctxWithForms("not-locale", { preference: "en" })), "zh");
});
