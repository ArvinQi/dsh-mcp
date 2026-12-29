import { randomBytes } from "node:crypto";
import { Service } from "@deepseek-ai/cordis";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import * as mcpClient from "./mcp-client.js";
import { createToolStats, formatStatsReport } from "./tool-stats.js";
import { staticTokenInfo } from "./token-info.js";
import { clearAuthorizationResult, clearStoredTokens, createOAuthProvider, createToolAuthorizationUrl, hasPendingAuthorization, isExpiredAuthorizationError, isOAuthRequired, lastAuthorizationError, OAUTH_REQUIRED_CODE, oauthCredentialRefs, oauthTokenStatus, openAuthorizationUrl, pendingAuthorizationUrl } from "./oauth.js";
import { ensureSystemCaTrust } from "./system-ca.js";
import { probeConnection } from "./probe.js";
import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { hostText } from "./host-locales.js";
import { applyToolControl } from "./tool-assembly.js";
import { withoutAuthorization } from "./mcp-headers.js";
import { createQueryGuard, rankMatches, scoreTool } from "./tool-search.js";
import { installAdmissionGate, shouldAdmitTool } from "./tool-admission.js";
import { installAgentToolView, supportsAgentRestriction } from "./agent-tool-view.js";
import { readDeclaredServers, toMirrorRecord } from "./cordis-servers.js";
import { managedIds, writeManagedIds } from "./patch-writer.js";
import z from "@deepseek-ai/schemastery";
import { z as z$1 } from "zod";
import { defineDomain, domainTable } from "@deepseek-ai/dsh-storage-domain";
//#region lib/types/spec.js
/**
* Durable storage-domain declaration and wire-boundary validation for managed
* MCP server definitions. Record schemas are zod (the domain layer's language);
* request validation reuses the same field schemas so the durable and wire
* boundaries cannot drift.
* @module @deepseek-ai/dsh-mcp-manager/src/spec
*/
/** MCP tool namespace: the same contract mcp-client enforces. */
const serverNameSchema = z$1.string().regex(/^[A-Za-z0-9_-]{1,32}$/, { message: "serverName must match [A-Za-z0-9_-]{1,32}" });
/** POSIX shell identifier, the shape of an injected environment variable. */
const envVarNameSchema = z$1.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, { message: "environment variable name must be a POSIX identifier" });
const positiveIntegerSchema = z$1.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const headerSchema = z$1.object({
	name: z$1.string().min(1),
	value: z$1.string()
});
const envEntrySchema = z$1.discriminatedUnion("secret", [z$1.object({
	name: envVarNameSchema,
	secret: z$1.literal(false),
	value: z$1.string().default("")
}), z$1.object({
	name: envVarNameSchema,
	secret: z$1.literal(true),
	value: z$1.string().optional()
})]);
/**
* Durable sidecar record per server id. `origin`/`declaredIn`/`declaredRowId`
* mark a mirror imported from a Cordis patch layer (a read-only copy owned by
* the composition); rows created here default to `origin: "plugin"`. `stale`
* marks a mirror whose declaration disappeared from the patch layers.
*
* `origin` is deliberately a free string: the domain validates every stored
* record when it opens, so an enum here turns one hand-edited row into a
* plugin-wide failure ("stored record … does not match its schema") that also
* takes the management page and every `mcp__*` tool down with it. Unknown
* provenance degrades to the writable `plugin` meaning at the read sites
* instead; only `"cordis"` carries extra behaviour (read-only mirror).
*/
const mcpServerRowSchema = z$1.object({
	id: z$1.string().min(1).transform((value) => value),
	serverName: serverNameSchema,
	transport: z$1.union([z$1.literal("stdio"), z$1.literal("streamable-http")]),
	enabled: z$1.boolean(),
	command: z$1.string(),
	args: z$1.array(z$1.string()).default([]),
	cwd: z$1.string().default(""),
	url: z$1.string(),
	headers: z$1.array(headerSchema).default([]),
	env: z$1.array(envEntrySchema).default([]),
	toolCallTimeoutMs: positiveIntegerSchema,
	failOnStartupError: z$1.boolean().default(false),
	oauth: z$1.boolean().default(false),
	origin: z$1.string().default("plugin"),
	declaredIn: z$1.string().optional(),
	declaredRowId: z$1.string().optional(),
	stale: z$1.boolean().default(false)
}).superRefine((row, ctx) => {
	if (row.transport === "stdio" && row.command.trim().length === 0) ctx.addIssue({
		code: "custom",
		path: ["command"],
		message: "stdio transport requires a command"
	});
	if (row.transport === "streamable-http") try {
		const parsed = new URL(row.url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("non-http protocol");
	} catch {
		ctx.addIssue({
			code: "custom",
			path: ["url"],
			message: "streamable-http requires an absolute http(s) URL"
		});
	}
	// Same-name custom headers are allowed (matches other MCP clients).
	const envNames = /* @__PURE__ */ new Set();
	row.env.forEach((entry, index) => {
		if (envNames.has(entry.name)) ctx.addIssue({
			code: "custom",
			path: [
				"env",
				index,
				"name"
			],
			message: `duplicate environment variable '${entry.name}'`
		});
		envNames.add(entry.name);
	});
});
/** Durable sidecar record per server id. */
const mcpServersDomainSpec = defineDomain({
	name: "mcp_servers",
	version: 0,
	tables: { servers: domainTable(mcpServerRowSchema),
	// Process-level environment variables: shared by every server — passed into
	// every stdio child process's environment and available to streamable-http
	// header substitution. Plain values live here; secret values are stored in
	// the credentials document under DSH_MCP_ENV_<name>.
	global_env: domainTable(z$1.object({
		name: envVarNameSchema,
		secret: z$1.boolean(),
		value: z$1.string().default("")
	}))
} });
/** Where the management page is displayed; `sidebar` is the default. */
const uiPlacementSchema = z$1.union([z$1.literal("sidebar"), z$1.literal("settings"), z$1.literal("both")]);
/** Normalize one arbitrary value to a placement, or undefined when it is not one. */
function toUiPlacement(value) {
	return value === "sidebar" || value === "settings" || value === "both" ? value : void 0;
}
/** Single row holding the UI preferences of this plugin. */
const UI_PREFS_KEY = "view";
/**
* Browser-facing preferences. A separate domain on purpose: a bad server row
* must never be able to take the management page down with it, and vice versa
* (a malformed preference row is caught here instead of failing `mcp_servers`).
*/
const mcpUiDomainSpec = defineDomain({
	name: "mcp_ui",
	version: 0,
	tables: { prefs: domainTable(z$1.object({
	placement: uiPlacementSchema.default("sidebar"),
	// Public tool names (`mcp__server__tool`) the operator wants always visible,
	// independent of the per-Session hot set.
	pins: z$1.array(z$1.string()).default([]),
	// Per-server search keywords (Chinese habits over English tool names),
	// keyed by serverName: `{ "gitlab-mcp": ["提交", "评审", "MR"] }`.
	aliases: z$1.record(z$1.string(), z$1.array(z$1.string())).default({})
})) }
});
/**
* Named server sets ("toolset presets"): one click switches which servers are
* enabled globally. Stored as one row per preset, keyed by a slug of its name.
*/
const mcpPresetsDomainSpec = defineDomain({
	name: "mcp_presets",
	version: 0,
	tables: { sets: domainTable(z$1.object({
	name: z$1.string(),
	servers: z$1.array(z$1.string()).default([]),
	updatedAt: z$1.number().default(0)
})) }
});
/** Single row holding per-tool usage counters; tolerant by design. */
const STATS_KEY = "usage";
const mcpStatsDomainSpec = defineDomain({
	name: "mcp_stats",
	version: 0,
	tables: { counters: domainTable(z$1.object({
	// Public tool name -> running totals; free-form so a hand-edited or
	// future-shaped row degrades instead of failing the domain.
	tools: z$1.record(z$1.string(), z$1.unknown()).default({}),
	version: z$1.number().default(1)
})) }
});
/**
* Per-Session tool scope: a row per SessionId listing the servers that Session
* may use. A row's presence switches that Session to "only these"; Sessions
* without a row keep the global behaviour, so nothing changes until asked.
*/
const mcpScopeDomainSpec = defineDomain({
	name: "mcp_scope",
	version: 0,
	tables: { scopes: domainTable(z$1.object({
	servers: z$1.array(z$1.string()).default([]),
	updatedAt: z$1.number().default(0)
})) }
});
/** Thrown by {@link validateServerInput}; the service maps it to `MCP_INVALID_SPEC`. */
var McpServerValidationError = class extends Error {
	/** Discriminates validation failures from internal errors at the Remote boundary. */
	code = "MCP_INVALID_SPEC";
	/**
	* @param message - Human-readable reason safe to render in a management UI.
	*/
	constructor(message) {
		super(message);
		this.name = "McpServerValidationError";
	}
};
/**
* Validate one upsert/test request at the wire boundary.
* @param server - The submitted definition.
* @param env - The submitted env rows (including values to store).
* @throws {@link McpServerValidationError} with a readable reason.
*/
function validateServerInput(server, env) {
	if (!serverNameSchema.safeParse(server.serverName).success) throw new McpServerValidationError("serverName must match [A-Za-z0-9_-]{1,32}");
	if (server.transport === "stdio") {
		if (server.command.trim().length === 0) throw new McpServerValidationError("stdio transport requires a command");
		if (server.cwd.length > 0 && !/^(?:[A-Za-z]:[\\/]|[/\\])/.test(server.cwd)) throw new McpServerValidationError("cwd must be an absolute path or empty");
	} else try {
		const parsed = new URL(server.url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("non-http protocol");
	} catch {
		throw new McpServerValidationError("streamable-http requires an absolute http(s) URL");
	}
	if (!Number.isInteger(server.toolCallTimeoutMs) || server.toolCallTimeoutMs <= 0) throw new McpServerValidationError("toolCallTimeoutMs must be a positive integer");
	// Custom headers pass through unvalidated (same-name headers are allowed,
	// matching other MCP clients); only a blank name is rejected.
	for (const header of server.headers) {
		if (header.name.trim().length === 0) throw new McpServerValidationError("header names must not be blank");
	}
	const envNames = /* @__PURE__ */ new Set();
	for (const entry of env) {
		if (!envVarNameSchema.safeParse(entry.name).success) throw new McpServerValidationError(`environment variable name '${entry.name}' must be a POSIX identifier`);
		if (envNames.has(entry.name)) throw new McpServerValidationError(`duplicate environment variable '${entry.name}'`);
		envNames.add(entry.name);
	}
}
/**
* Build the durable row for one request, stripping secret values so they can
* only ever live in the credentials document.
*
* `previous` is the row being replaced: provenance written when a declaration
* was taken over (`declaredIn` / `declaredRowId`) must survive every later
* save, otherwise "give back" would lose the patch row it has to re-enable.
* @param id - Server id (existing or freshly minted).
* @param server - The validated definition.
* @param env - The validated env rows.
* @param previous - The stored row this write replaces, when there is one.
* @returns The row to persist.
*/
function toServerRow(id, server, env, previous) {
	return {
		id,
		serverName: server.serverName,
		transport: server.transport,
		enabled: server.enabled,
		command: server.command,
		args: [...server.args],
		cwd: server.cwd,
		url: server.url,
		headers: server.headers.map((header) => ({
			name: header.name,
			value: header.value
		})),
		env: env.map((entry) => entry.secret ? {
			name: entry.name,
			secret: true
		} : {
			name: entry.name,
			secret: false,
			value: entry.value ?? ""
		}),
		toolCallTimeoutMs: server.toolCallTimeoutMs,
		failOnStartupError: server.failOnStartupError,
		// The OAuth switch is explicit: a caller that states nothing (the JSON
		// editor omitting the field) keeps the previous choice.
		oauth: server.oauth === true ? true : server.oauth === false ? false : previous?.oauth === true,
		// Rows created here are the manager's own; mirrors imported from a
		// Cordis patch layer are written by syncDeclared with origin "cordis".
		origin: "plugin",
		stale: false,
		...previous?.declaredIn === void 0 ? {} : { declaredIn: previous.declaredIn },
		...previous?.declaredRowId === void 0 ? {} : { declaredRowId: previous.declaredRowId }
	};
}
/**
* Normalize a JSON-editor header value into the wire header-array shape.
* Accepts `{ "Name": "value" }` or `[{name, value}]`; anything else yields
* an empty header set.
* @param headers - The submitted headers.
* @returns The wire header array.
*/
function normalizeHeaders(headers) {
	if (Array.isArray(headers)) return headers.map((header) => ({
		name: String(header?.name ?? ""),
		value: String(header?.value ?? "")
	}));
	if (headers !== null && typeof headers === "object") return Object.entries(headers).map(([name, value]) => ({
		name,
		value: String(value ?? "")
	}));
	return [];
}
/**
* Substitute `${NAME}` placeholders and bare variable names in one header
* value. Resolution order per variable: the server's resolved env (including
* secrets), then the process-level env table, then the process environment.
* A bare value that exactly matches a configured variable name is treated as
* a reference to that variable. Unresolved placeholders stay literal so a
* missing variable never silently empties a header.
* @param value - The stored header value (may contain `${NAME}` tokens or be a bare variable name).
* @param env - The server's resolved environment variables.
* @param globalEnv - The process-level environment variables.
* @returns The header value with known variables substituted.
*/
function interpolateEnv(value, env, globalEnv) {
	const text = String(value);
	const substituted = text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name) => {
		if (env !== null && typeof env === "object" && env[name] !== void 0 && env[name] !== "") return env[name];
		if (globalEnv !== null && typeof globalEnv === "object" && globalEnv[name] !== void 0 && globalEnv[name] !== "") return globalEnv[name];
		if (process.env[name] !== void 0 && process.env[name] !== "") return process.env[name];
		return match;
	});
	const trimmed = substituted.trim();
	if (env !== null && typeof env === "object" && env[trimmed] !== void 0 && env[trimmed] !== "") return env[trimmed];
	if (globalEnv !== null && typeof globalEnv === "object" && globalEnv[trimmed] !== void 0 && globalEnv[trimmed] !== "") return globalEnv[trimmed];
	return substituted;
}
//#endregion
//#region lib/types/index.js
/**
* MCP manager service: owns persisted MCP server definitions, mounts one
* `mcp-client` instance per enabled server at runtime, injects each server's
* environment variables (plain values from the definition, secrets from the
* credentials document) into its stdio child, and exposes list/upsert/remove/
* test to the browser through the `mcpManager` Remote namespace.
*
* Lifecycle: a definition change reconciles the live mount without a Host
* restart; a secret written through any surface restarts the affected server
* so the new value reaches the next spawned child.
* @module @deepseek-ai/dsh-mcp-manager
*/
var __runInitializers = function(thisArg, initializers, value) {
	var useValue = arguments.length > 2;
	for (var i = 0; i < initializers.length; i++) value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg);
	return useValue ? value : void 0;
};
var __esDecorate = function(ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
	function accept(f) {
		if (f !== void 0 && typeof f !== "function") throw new TypeError("Function expected");
		return f;
	}
	var kind = contextIn.kind, key = kind === "getter" ? "get" : kind === "setter" ? "set" : "value";
	var target = !descriptorIn && ctor ? contextIn["static"] ? ctor : ctor.prototype : null;
	var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {});
	var _, done = false;
	for (var i = decorators.length - 1; i >= 0; i--) {
		var context = {};
		for (var p in contextIn) context[p] = p === "access" ? {} : contextIn[p];
		for (var p in contextIn.access) context.access[p] = contextIn.access[p];
		context.addInitializer = function(f) {
			if (done) throw new TypeError("Cannot add initializers after decoration has completed");
			extraInitializers.push(accept(f || null));
		};
		var result = (0, decorators[i])(kind === "accessor" ? {
			get: descriptor.get,
			set: descriptor.set
		} : descriptor[key], context);
		if (kind === "accessor") {
			if (result === void 0) continue;
			if (result === null || typeof result !== "object") throw new TypeError("Object expected");
			if (_ = accept(result.get)) descriptor.get = _;
			if (_ = accept(result.set)) descriptor.set = _;
			if (_ = accept(result.init)) initializers.unshift(_);
		} else if (_ = accept(result)) if (kind === "field") initializers.unshift(_);
		else descriptor[key] = _;
	}
	if (target) Object.defineProperty(target, contextIn.name, descriptor);
	done = true;
};
/** Credential reference namespace prefix for secret env values. */
const SECRET_REF_PREFIX = "DSH_MCP_";
/** Credential reference namespace prefix for process-level secret env values. */
const GLOBAL_ENV_REF_PREFIX = "DSH_MCP_ENV_";
/** Credential reference namespace prefix for per-server OAuth tokens/clients (see lib/oauth.js). */
const OAUTH_REF_PREFIX = "DSH_MCP_OAUTH_";
/** Health tick: how often failed mounts are retried, and the per-server floor. */
const HEALTH_TICK_MS = 60_000;
const HEALTH_RETRY_MS = 120_000;
const Config = z.object({
	probeTimeoutMs: z.number().min(1).default(15e3),
	/** When true, mounts open the browser for OAuth authorization on their own (legacy behavior); default true restores mount-time auto authorization. */
	allowBrowserOnMount: z.boolean().default(true),
	/** Default display location of the management page; a value chosen in the page itself wins. */
	placement: z.string().default("sidebar")
});
/** The mcp-client plugin as a Cordis object plugin, mounted per server. */
const MCP_CLIENT_PLUGIN = {
	name: mcpClient.name,
	inject: mcpClient.inject,
	Config: mcpClient.Config,
	apply: mcpClient.apply
};
/** Keep a thrown value readable for Remote failures and logs. */
function errorText(error) {
	return error instanceof Error ? error.message : String(error);
}
/**
* The global-env name one header value substitutes from, when it is a
* placeholder this manager would resolve. The composition's own client has no
* substitution, so a placeholder header means the declaration can only work
* while this manager owns the mount.
* @param value - the stored header value.
* @param envNames - the configured process-level env names.
* @returns the matched env name, or undefined when the value is literal.
*/
function placeholderName(value, envNames) {
	const text = String(value ?? "");
	const candidates = [...text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((match) => match[1]);
	const trimmed = text.trim();
	if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) candidates.push(trimmed);
	return candidates.find((name) => envNames.includes(name));
}
/** Whether two server records carry the same content (mirror refresh guard). */
function sameRecord(left, right) {
	return left.serverName === right.serverName && left.transport === right.transport && left.enabled === right.enabled && left.command === right.command && left.cwd === right.cwd && left.url === right.url && left.toolCallTimeoutMs === right.toolCallTimeoutMs && left.failOnStartupError === right.failOnStartupError && left.oauth === right.oauth && left.declaredIn === right.declaredIn && left.declaredRowId === right.declaredRowId && left.stale === right.stale && JSON.stringify(left.args) === JSON.stringify(right.args) && JSON.stringify(left.headers) === JSON.stringify(right.headers) && JSON.stringify(left.env) === JSON.stringify(right.env);
}
/**
* The managed server id a credential reference belongs to, when the reference
* is one of this manager's secret env refs.
* @param ref - A credential reference.
* @returns the server id, or undefined when the ref is not managed.
*/
function managedServerId(ref) {
	if (!ref.startsWith(SECRET_REF_PREFIX)) return void 0;
	// The ref is `<prefix><serverId>_<env name>`, and BOTH halves may contain
	// `_` (ids are `mcp_<12 hex>`, env names are arbitrary POSIX names), so
	// splitting on the last `_` misreads any name containing one. Match the id's
	// fixed shape instead.
	const match = /^(mcp_[0-9a-f]{12})_/.exec(ref.slice(SECRET_REF_PREFIX.length));
	return match === null ? void 0 : match[1];
}
/** Credential reference holding one secret env value. */
function secretRef(id, name) {
	return credentialRef(`${SECRET_REF_PREFIX}${id}_${name}`);
}
/** Credential reference holding one process-level secret env value. */
function globalEnvRef(name) {
	return credentialRef(`${GLOBAL_ENV_REF_PREFIX}${name}`);
}
/** Brand a fresh random server id at the minting boundary. */
function mintServerId(existing) {
	for (let attempt = 0; attempt < 10; attempt += 1) {
		const id = `mcp_${randomBytes(6).toString("hex")}`;
		if (!existing.has(id)) return id;
	}
	throw new Error("mcp-manager: failed to mint a unique server id");
}
/**
* The managed MCP server registry, exposed to the browser as the `mcpManager`
* Remote namespace.
*/
let McpManagerService = (() => {
	let _classSuper = TypertRemoteService;
	let _instanceExtraInitializers = [];
	let _list_decorators;
	let _upsert_decorators;
	let _upsertJson_decorators;
	let _delete_decorators;
	let _test_decorators;
	let _toolsList_decorators;
	let _toolsSet_decorators;
	let _toolsMode_decorators;
	let _toolsClearHot_decorators;
	let _envList_decorators;
	let _envSet_decorators;
	let _adopt_decorators;
	let _release_decorators;
	let _oauthStart_decorators;
	let _oauthStatus_decorators;
	let _uiPrefs_decorators;
	let _uiPrefsSet_decorators;
	let _toolStats_decorators;
	let _toolStatsReset_decorators;
	let _sessionScopes_decorators;
	let _sessionScopeClear_decorators;
	let _health_decorators;
	let _presets_decorators;
	let _presetSave_decorators;
	let _presetApply_decorators;
	let _presetDelete_decorators;
	let _sessionScopeSet_decorators;
	return class McpManagerService extends _classSuper {
		static {
			const _metadata = typeof Symbol === "function" && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0;
			_list_decorators = [Remote("list")];
			_upsert_decorators = [Remote("upsert")];
			_upsertJson_decorators = [Remote("upsertJson")];
			_delete_decorators = [Remote("delete")];
			_test_decorators = [Remote("test")];
			_toolsList_decorators = [Remote("toolsList")];
			_toolsSet_decorators = [Remote("toolsSet")];
			_toolsMode_decorators = [Remote("toolsMode")];
			_toolsClearHot_decorators = [Remote("toolsClearHot")];
			_envList_decorators = [Remote("envList")];
			_envSet_decorators = [Remote("envSet")];
			_adopt_decorators = [Remote("adopt")];
			_release_decorators = [Remote("release")];
			_oauthStart_decorators = [Remote("oauthStart")];
			_oauthStatus_decorators = [Remote("oauthStatus")];
			_uiPrefs_decorators = [Remote("uiPrefs")];
			_uiPrefsSet_decorators = [Remote("uiPrefsPatch")];
			_toolStats_decorators = [Remote("stats")];
			_toolStatsReset_decorators = [Remote("statsReset")];
			_sessionScopes_decorators = [Remote("sessionScopes")];
			_sessionScopeClear_decorators = [Remote("sessionScopeClear")];
			_health_decorators = [Remote("health")];
			_presets_decorators = [Remote("presets")];
			_presetSave_decorators = [Remote("presetSave")];
			_presetApply_decorators = [Remote("presetApply")];
			_presetDelete_decorators = [Remote("presetDelete")];
			_sessionScopeSet_decorators = [Remote("sessionScopeSet")];
			__esDecorate(this, null, _list_decorators, {
				kind: "method",
				name: "list",
				static: false,
				private: false,
				access: {
					has: (obj) => "list" in obj,
					get: (obj) => obj.list
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _upsert_decorators, {
				kind: "method",
				name: "upsert",
				static: false,
				private: false,
				access: {
					has: (obj) => "upsert" in obj,
					get: (obj) => obj.upsert
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _delete_decorators, {
				kind: "method",
				name: "delete",
				static: false,
				private: false,
				access: {
					has: (obj) => "delete" in obj,
					get: (obj) => obj.delete
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _upsertJson_decorators, {
				kind: "method",
				name: "upsertJson",
				static: false,
				private: false,
				access: {
					has: (obj) => "upsertJson" in obj,
					get: (obj) => obj.upsertJson
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _test_decorators, {
				kind: "method",
				name: "test",
				static: false,
				private: false,
				access: {
					has: (obj) => "test" in obj,
					get: (obj) => obj.test
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _toolsList_decorators, {
				kind: "method",
				name: "toolsList",
				static: false,
				private: false,
				access: {
					has: (obj) => "toolsList" in obj,
					get: (obj) => obj.toolsList
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _toolsSet_decorators, {
				kind: "method",
				name: "toolsSet",
				static: false,
				private: false,
				access: {
					has: (obj) => "toolsSet" in obj,
					get: (obj) => obj.toolsSet
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _toolsMode_decorators, {
				kind: "method",
				name: "toolsMode",
				static: false,
				private: false,
				access: {
					has: (obj) => "toolsMode" in obj,
					get: (obj) => obj.toolsMode
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _toolsClearHot_decorators, {
				kind: "method",
				name: "toolsClearHot",
				static: false,
				private: false,
				access: {
					has: (obj) => "toolsClearHot" in obj,
					get: (obj) => obj.toolsClearHot
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _envList_decorators, {
				kind: "method",
				name: "envList",
				static: false,
				private: false,
				access: {
					has: (obj) => "envList" in obj,
					get: (obj) => obj.envList
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _envSet_decorators, {
				kind: "method",
				name: "envSet",
				static: false,
				private: false,
				access: {
					has: (obj) => "envSet" in obj,
					get: (obj) => obj.envSet
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _adopt_decorators, {
				kind: "method",
				name: "adopt",
				static: false,
				private: false,
				access: {
					has: (obj) => "adopt" in obj,
					get: (obj) => obj.adopt
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _release_decorators, {
				kind: "method",
				name: "release",
				static: false,
				private: false,
				access: {
					has: (obj) => "release" in obj,
					get: (obj) => obj.release
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _oauthStart_decorators, {
				kind: "method",
				name: "oauthStart",
				static: false,
				private: false,
				access: {
					has: (obj) => "oauthStart" in obj,
					get: (obj) => obj.oauthStart
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _oauthStatus_decorators, {
				kind: "method",
				name: "oauthStatus",
				static: false,
				private: false,
				access: {
					has: (obj) => "oauthStatus" in obj,
					get: (obj) => obj.oauthStatus
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _uiPrefs_decorators, {
				kind: "method",
				name: "uiPrefs",
				static: false,
				private: false,
				access: {
					has: (obj) => "uiPrefs" in obj,
					get: (obj) => obj.uiPrefs
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _uiPrefsSet_decorators, {
				kind: "method",
				name: "uiPrefsPatch",
				static: false,
				private: false,
				access: {
					has: (obj) => "uiPrefsPatch" in obj,
					get: (obj) => obj.uiPrefsPatch
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _toolStats_decorators, {
				kind: "method",
				name: "toolStats",
				static: false,
				private: false,
				access: {
					has: (obj) => "toolStats" in obj,
					get: (obj) => obj.toolStats
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _toolStatsReset_decorators, {
				kind: "method",
				name: "toolStatsReset",
				static: false,
				private: false,
				access: {
					has: (obj) => "toolStatsReset" in obj,
					get: (obj) => obj.toolStatsReset
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _sessionScopes_decorators, {
				kind: "method",
				name: "sessionScopeList",
				static: false,
				private: false,
				access: {
					has: (obj) => "sessionScopeList" in obj,
					get: (obj) => obj.sessionScopeList
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _sessionScopeSet_decorators, {
				kind: "method",
				name: "sessionScopeSet",
				static: false,
				private: false,
				access: { has: (obj) => "sessionScopeSet" in obj, get: (obj) => obj.sessionScopeSet },
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _presets_decorators, {
				kind: "method",
				name: "presetsList",
				static: false,
				private: false,
				access: { has: (obj) => "presetsList" in obj, get: (obj) => obj.presetsList },
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _presetSave_decorators, {
				kind: "method",
				name: "presetSave",
				static: false,
				private: false,
				access: { has: (obj) => "presetSave" in obj, get: (obj) => obj.presetSave },
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _presetApply_decorators, {
				kind: "method",
				name: "presetApply",
				static: false,
				private: false,
				access: { has: (obj) => "presetApply" in obj, get: (obj) => obj.presetApply },
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _presetDelete_decorators, {
				kind: "method",
				name: "presetDelete",
				static: false,
				private: false,
				access: { has: (obj) => "presetDelete" in obj, get: (obj) => obj.presetDelete },
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _health_decorators, {
				kind: "method",
				name: "health",
				static: false,
				private: false,
				access: {
					has: (obj) => "health" in obj,
					get: (obj) => obj.health
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			__esDecorate(this, null, _sessionScopeClear_decorators, {
				kind: "method",
				name: "sessionScopeClear",
				static: false,
				private: false,
				access: {
					has: (obj) => "sessionScopeClear" in obj,
					get: (obj) => obj.sessionScopeClear
				},
				metadata: _metadata
			}, null, _instanceExtraInitializers);
			if (_metadata) Object.defineProperty(this, Symbol.metadata, {
				enumerable: true,
				configurable: true,
				writable: true,
				value: _metadata
			});
		}
		static inject = [
			"storageDomain",
			"credentials",
			"tools"
		];
		static Config = Config;
		table = __runInitializers(this, _instanceExtraInitializers);
		/**
		* MCP servers declared natively in the Cordis patch layers. The
		* composition already mounts them, so this manager lists them read-only
		* and never mounts a same-name row of its own (two mounts under one
		* serverName is a tool-registry conflict, not an override).
		*/
		declaredServers = [];
		/** Per-layer patch read diagnostics surfaced to the Settings page. */
		declaredLayers = [];
		/** Non-fatal patch read problems; absent layers are not problems. */
		declaredWarnings = [];
		/** Non-fatal import problems for the mirrors written into the table. */
		importWarnings = [];
		/** Live mcp-client mounts keyed by server id. */
		mounts = /* @__PURE__ */ new Map();
		/**
		* Ids this manager has mounted at least once. A `mcp__<server>__` tool
		* that still lingers right after this manager disposed its own mount is
		* ours, not a composition-declared client's — without this the
		* "foreign tools" guard would refuse to remount a row the user just
		* disabled and re-enabled.
		*/
		everMounted = /* @__PURE__ */ new Set();
		/**
		* Server names whose one automatic browser authorization this process
		* already consumed (see {@link claimAutoBrowser}).
		*/
		autoBrowserOpened = /* @__PURE__ */ new Set();
		/** Per-id operation chain serializing reconcile, remove, and restart jobs. */
		operationTails = /* @__PURE__ */ new Map();
		/** Server ids whose secret writes are this manager's own; skip restart echoes. */
		suppressRestart = /* @__PURE__ */ new Set();
		probeTimeoutMs;
		/** Whether mounts may open the browser for OAuth authorization (see {@link Config.allowBrowserOnMount}). */
		allowBrowserOnMount;
		/** Config-level default display location, used until the user picks one in the page. */
		placementDefault = "sidebar";
		/**
		* In-memory mirror of the durable UI preferences. The admission gate runs
		* once per model step, so pins and aliases must be readable synchronously;
		* the storage row stays the source of truth and every write updates both.
		*/
		uiPrefsState = {
			placement: "sidebar",
			pins: [],
			aliases: {}
		};
		/** Pinned tool names as a Set — the shape the admission predicate wants. */
		pinned = /* @__PURE__ */ new Set();
		/** serverName → search keywords. */
		toolAliases = /* @__PURE__ */ new Map();
		/** Stored UI preferences; undefined when that domain could not be opened (the page still works). */
		uiTable;
		/**
		* Opens the authorization page in the user's browser for the settings
		* page's button. A host-side field so tests (and embedders) can replace
		* it: a client-side `window.open` is denied or flashes-and-closes inside
		* the DSH shell, while this runs `open`/`xdg-open`/`start` detached.
		*/
		openAuthorizationPage = openAuthorizationUrl;
		/** Per-tool enable switches: a stored `false` disables that tool; absent means enabled. */
		toolSwitches = /* @__PURE__ */ new Map();
		/** Injection mode: `search` (default) injects only resident + hot tools; `full` injects every enabled tool. */
		toolMode = "search";
		/** Recently searched or called MCP tools, LRU-bounded; injected under search mode. */
		hotTools = /* @__PURE__ */ new Map();
		/**
		* Same-query guard for `mcp_tool_search` (issue #29): a model that is
		* certain a tool exists retries the identical search, so the second one
		* must answer "you already asked" instead of printing the list again.
		*/
		searchGuard = createQueryGuard();
		/** LRU bound for {@link hotTools}. */
		static HOT_LIMIT = 60;
		/**
		* Restores the patched `ctx.tools.register`; set only on cores that expose
		* the per-step admission seam (DSH ≥ 0.2.2, see lib/tool-admission.js).
		*/
		disposeAdmissionGate;
		/** Whether the adapter's registration gate is enforcing switches and `search` mode. */
		admissionGateInstalled = false;
		/**
		* Set once a `system-prompt/assemble` payload arrives without a tool list,
		* i.e. the core moved admission outside the waterfall. Distinguishes "the
		* gate carries this core" from "nothing filters here".
		*/
		assembleSeamBlocked = false;
		/**
		* @param ctx - Host context carrying storage, credentials, and the tool registry.
		* @param config - Resolved manager configuration.
		*/
		constructor(ctx, config) {
			// The Cordis service key must be ours alone: DSH >= 0.2.2-rc.3 ships
			// an official `McpServerManager` that registers the `mcpManager`
			// service key, and Cordis refuses a second registration of the same
			// key (issue #25). The wire namespace is passed explicitly so the
			// Remote contract stays `mcpManager/*` — the browser half and every
			// existing endpoint keep working, and the gateway routes by
			// `<namespace>/<method>` rather than by service key.
			super(ctx, "dshMcpManager", { namespace: "mcpManager" });
			this.probeTimeoutMs = config.probeTimeoutMs;
			this.allowBrowserOnMount = config.allowBrowserOnMount;
			this.placementDefault = toUiPlacement(config.placement) ?? "sidebar";
		}
		/** Open the storage domain, mount stored servers, and subscribe to secret changes. */
		async [Service.init]() {
			// HTTPS MCP endpoints are verified against the operating-system trust
			// store in addition to Node's bundled roots (see lib/system-ca.js):
			// corporate/internal CAs exist only in the OS store, while both the
			// streamable-http transport and the OAuth discovery/registration/token
			// calls go through the process-wide fetch.
			const caTrust = ensureSystemCaTrust();
			if (caTrust.applied) this.ctx.logger.info(`mcp-manager: merged ${caTrust.added} system CA certificate(s) into the default TLS trust store`);
			else this.ctx.logger.debug(`mcp-manager: system CA trust unchanged (${caTrust.reason})`);
			const domain = await this.ctx.storageDomain.open(mcpServersDomainSpec);
			this.ctx.effect(() => async () => {
				await this.teardownAll();
				await domain.close();
			}, "mcp-manager.domainClose");
			this.table = domain.table("servers");
			this.envTable = domain.table("global_env");
			// UI preferences live in their own domain and are optional: a failure
			// here must cost at most the remembered display location, never the
			// management page or the server registry.
			try {
				const uiDomain = await this.ctx.storageDomain.open(mcpUiDomainSpec);
				this.ctx.effect(() => async () => {
					await uiDomain.close();
				}, "mcp-manager.uiDomainClose");
				this.uiTable = uiDomain.table("prefs");
				this.reloadUiPrefs();
			} catch (error) {
				this.ctx.logger.warn(`mcp-manager: UI preferences unavailable (${errorText(error)}); using the default display location`);
				this.uiTable = void 0;
			}
			// Usage counters: their own domain, their own failure mode. The
			// observer is process-wide (mcp-client is mounted per server), so it
			// is installed once here and flushed on a debounce.
			this.stats = createToolStats();
			try {
				const statsDomain = await this.ctx.storageDomain.open(mcpStatsDomainSpec);
				this.ctx.effect(() => async () => {
					this.flushToolStats();
					await statsDomain.close();
				}, "mcp-manager.statsDomainClose");
				this.statsTable = statsDomain.table("counters");
				const row = this.statsTable.get(STATS_KEY);
				if (row !== undefined) {
					const restored = this.stats.restore(row);
					this.ctx.logger.debug(`mcp-manager: restored usage for ${restored} tool(s)`);
				} else {
					// Materialize the row on first activation: it makes the domain's
					// health observable (a file appears) instead of waiting for the
					// first tool call to prove the wiring works.
					this.flushToolStats();
				}
			} catch (error) {
				this.ctx.logger.warn(`mcp-manager: usage statistics unavailable (${errorText(error)})`);
				this.statsTable = void 0;
			}
			// Presets: optional sidecar domain, same failure policy as the others.
			try {
				const presetDomain = await this.ctx.storageDomain.open(mcpPresetsDomainSpec);
				this.ctx.effect(() => async () => {
					await presetDomain.close();
				}, "mcp-manager.presetDomainClose");
				this.presetTable = presetDomain.table("sets");
			} catch (error) {
				this.ctx.logger.warn(`mcp-manager: toolset presets unavailable (${errorText(error)})`);
				this.presetTable = void 0;
			}
			// Per-Session scopes: optional like the other sidecar domains.
			this.sessionScopes = /* @__PURE__ */ new Map();
			try {
				const scopeDomain = await this.ctx.storageDomain.open(mcpScopeDomainSpec);
				this.ctx.effect(() => async () => {
					await scopeDomain.close();
				}, "mcp-manager.scopeDomainClose");
				this.scopeTable = scopeDomain.table("scopes");
				for (const [sessionId, row] of this.scopeTable.entries()) {
					this.sessionScopes.set(sessionId, new Set(row.servers));
				}
			} catch (error) {
				this.ctx.logger.warn(`mcp-manager: per-Session scopes unavailable (${errorText(error)})`);
				this.scopeTable = void 0;
			}
			mcpClient.setExecutionObserver((name, timing) => {
				this.stats.record(name, timing);
				this.scheduleStatsFlush();
			});
			this.ctx.effect(() => () => {
				mcpClient.setExecutionObserver(null);
				this.flushToolStats();
			}, "mcp-manager.statsObserver");
			const healthTimer = setInterval(() => this.healthTick(), HEALTH_TICK_MS);
			healthTimer.unref?.();
			this.ctx.effect(() => () => clearInterval(healthTimer), "mcp-manager.healthTimer");
			await this.migrateOAuthFlags();
			await this.refreshDeclared(false);
			this.reconcileDeclared();
			this.installToolControl();
			this.installCommand();
			this.ctx.on("credentials/reference-updated", (ref) => {
				// OAuth token/client refs (`DSH_MCP_OAUTH_<serverName>_<hash>` /
				// `DSH_MCP_OAUTH_CLIENT_...`) do not carry the managed server id,
				// so managedServerId() cannot resolve them. Resolve by the
				// sanitized serverName instead: after an authorization flow
				// stores tokens, remount every enabled server of that name so
				// its tools register without a manual refresh.
				if (ref.startsWith(OAUTH_REF_PREFIX)) {
					const rest = ref.slice(OAUTH_REF_PREFIX.length);
					const separator = rest.lastIndexOf("_");
					if (separator > 0) {
						const safeName = rest.slice(0, separator);
						for (const [id, row] of this.requireTable().entries()) {
							if (row.enabled && row.serverName.replace(/[^A-Za-z0-9_]/g, "_") === safeName && !this.suppressRestart.has(id)) {
								this.serialize(id, async () => {
									if (this.requireTable().get(id) !== void 0) await this.reconcileMount(id);
								});
							}
						}
					}
					return;
				}
				const id = managedServerId(ref);
				if (id === void 0 || this.suppressRestart.has(id)) return;
				this.serialize(id, async () => {
					if (this.requireTable().get(id) !== void 0) await this.reconcileMount(id);
				});
			});
		}
		/** Queue one job on a server's own operation chain. */
		serialize(id, job) {
			const run = (this.operationTails.get(id) ?? Promise.resolve()).then(job);
			this.operationTails.set(id, run.then(() => {}, () => {}));
			return run;
		}
		/** Resolve the table after the domain is open; a missing table is a boot bug. */
		requireTable() {
			if (this.table === void 0) throw new Error("mcp-manager: storage domain is not open");
			return this.table;
		}
		/** Resolve the process-level env table after the domain is open. */
		requireEnvTable() {
			if (this.envTable === void 0) throw new Error("mcp-manager: storage domain is not open");
			return this.envTable;
		}
		/**
		* Re-read the Cordis patch layers. Best-effort by design: a malformed
		* layer becomes a diagnostic, never a failure of the manager.
		* @param reconcile - when true (default), align live mounts afterwards.
		* @returns the currently declared servers.
		*/
		async refreshDeclared(reconcile = true) {
			try {
				const read = readDeclaredServers(this.ctx);
				this.declaredServers = read.servers;
				this.declaredLayers = read.layers;
				this.declaredWarnings = read.warnings;
			} catch (error) {
				this.declaredServers = [];
				this.declaredWarnings = [errorText(error)];
			}
			await this.syncDeclared();
			if (reconcile) this.reconcileDeclared();
			return this.declaredServers;
		}
		/**
		* Import the declared servers into the storage table as mirror rows
		* (`origin: "cordis"`). Import only: a row this manager created
		* (`origin: "plugin"`) is never overwritten, and a live mirror is
		* refreshed in place. Records are validated with the domain record
		* schema before writing, so an unusable declaration cannot poison the
		* next boot; declarations carrying `!!js` expressions are skipped by
		* design because their value is not resolvable outside the Loader.
		*/
		async syncDeclared() {
			const table = this.table;
			if (table === void 0) return;
			this.importWarnings = [];
			const declaredIds = /* @__PURE__ */ new Set();
			for (const entry of this.declaredServers) {
				const candidate = toMirrorRecord(entry);
				const rowId = candidate.id;
				declaredIds.add(rowId);
				if (entry.hasJsExpr) continue;
				const existing = table.get(rowId);
				if (existing !== void 0 && existing.origin !== "cordis") continue;
				const parsed = mcpServerRowSchema.safeParse(candidate);
				if (!parsed.success) {
					this.importWarnings.push(`${entry.serverName}: ${parsed.error.issues[0]?.message ?? "invalid declaration"}`);
					continue;
				}
				if (existing !== void 0 && sameRecord(existing, parsed.data)) continue;
				table.put(rowId, parsed.data).catch((error) => {
					this.ctx.logger.warn(`mcp-manager: mirror "${rowId}" write failed: ${errorText(error)}`);
				});
			}
			// A mirror whose declaration is gone has no owner left: the composition
			// no longer mounts it and this manager only ever copied it, so drop it
			// instead of accumulating an unremovable read-only row.
			const orphaned = [...table.entries()].filter(([id, row]) => row.origin === "cordis" && !declaredIds.has(id));
			for (const [id] of orphaned) {
				try {
					await table.delete(id);
					this.ctx.logger.info(`mcp-manager: removed mirror "${id}" whose declaration is gone`);
				} catch (error) {
					this.ctx.logger.warn(`mcp-manager: mirror "${id}" removal failed: ${errorText(error)}`);
				}
			}
			// Repair provenance lost by an older build: a managed row whose row
			// id sits in this manager's own disable block is an adopted row, so
			// its declaration source can be restored (the block is ours alone).
			const managedPaths = /* @__PURE__ */ new Map();
			for (const layer of this.declaredLayers) {
				if (!layer.exists) continue;
				for (const rowId of managedIds(layer.path)) if (!managedPaths.has(rowId)) managedPaths.set(rowId, layer.path);
			}
			if (managedPaths.size === 0) return;
			for (const [id, row] of table.entries()) {
				if (row.origin === "cordis" || typeof row.declaredIn === "string" || !String(id).startsWith("cordis:")) continue;
				const rowId = row.declaredRowId ?? String(id).slice(7);
				const path = managedPaths.get(rowId);
				if (path === void 0) continue;
				const parsed = mcpServerRowSchema.safeParse({
					...row,
					declaredIn: path,
					declaredRowId: rowId
				});
				if (!parsed.success) continue;
				table.put(id, parsed.data).catch((error) => {
					this.ctx.logger.warn(`mcp-manager: provenance repair for "${id}" failed: ${errorText(error)}`);
				});
			}
		}
		/** The enabled declaration that owns one server name, if any. */
		declaredBy(serverName) {
			return this.declaredServers.find((entry) => entry.serverName === serverName && entry.enabled);
		}
		/** One explicit adopt/release failure. */
		adoptFailure(code, message) {
			return {
				ok: false,
				error: {
					code,
					message
				}
			};
		}
		/** Poll until a server's native tools are unregistered, or the deadline passes. */
		async waitForRelease(serverName, timeoutMs) {
			return this.waitForTools(serverName, timeoutMs, false);
		}
		/**
		* Poll until a server's `mcp__<name>__` tools reach the wanted presence.
		* @param serverName - the declared server's name.
		* @param timeoutMs - how long to keep polling.
		* @param present - true waits for the tools to appear, false for them to go.
		* @returns whether the wanted state was observed.
		*/
		async waitForTools(serverName, timeoutMs, present = true) {
			const deadline = Date.now() + timeoutMs;
			for (;;) {
				if (this.serverHasTools(serverName) === present) return true;
				if (Date.now() >= deadline) return false;
				await new Promise((resolve) => setTimeout(resolve, 1e2));
			}
		}
		/** Poll one mount entry until it settles, or the deadline passes. */
		async settleMount(id, timeoutMs) {
			const deadline = Date.now() + timeoutMs;
			for (;;) {
				const phase = this.mounts.get(id)?.phase;
				// "No entry yet" is not a settled state: the serialized mount job
				// may not have registered its entry on the first poll.
				if (phase === "live" || phase === "failed") return phase;
				if (Date.now() >= deadline) return phase;
				await new Promise((resolve) => setTimeout(resolve, 1e2));
			}
		}
		/**
		* Take one declared server over so this manager owns its mount.
		*
		* A declaration cannot carry an OAuth provider or a managed secret, so
		* taking the server over is what makes browser authorization possible.
		* The order matters: the patch layer releases the name first (an
		* id-targeted `disabled: true` inside the file's managed block, which
		* this manager owns), then the plugin mounts its own row. Mounting
		* first would collide in the tool registry and roll back one side.
		* @param request - the declared server's `serverName`.
		* @returns the new managed view, or an explicit failure.
		*/
		async adopt(request) {
			const serverName = typeof request?.serverName === "string" ? request.serverName : "";
			await this.refreshDeclared(false);
			const entry = this.declaredServers.find((item) => item.serverName === serverName);
			const table = this.requireTable();
			const rowId = `cordis:${entry?.rowId ?? serverName}`;
			const existing = table.get(rowId);
			if (entry === void 0) {
				// Idempotent: already adopted under this name is a success.
				if (existing !== void 0 && existing.origin === "plugin") return {
					ok: true,
					server: await this.view(rowId, existing)
				};
				return this.adoptFailure("MCP_ADOPT_NOT_DECLARED", `no Cordis declaration named "${serverName}"`);
			}
			if (entry.rowId === void 0) return this.adoptFailure("MCP_ADOPT_NO_ID", "该声明行没有 id，无法在 patch 中定位；请先给它补一个 id");
			if (entry.hasJsExpr) return this.adoptFailure("MCP_ADOPT_JS_EXPR", "该声明含 !!js 表达式，值无法在 Loader 之外还原；请先改成字面值或 .env 变量");
			const parsed = mcpServerRowSchema.safeParse({
				...toMirrorRecord(entry),
				origin: "plugin",
				enabled: true,
				stale: false,
				// A declaration with no `Authorization` header is the shape an
				// OAuth-protected server has; default the switch on for the
				// takeover (it stays visible and editable in the form).
				oauth: entry.transport === "streamable-http" && !entry.headers.some((header) => header.name.toLowerCase() === "authorization")
			});
			if (!parsed.success) return this.adoptFailure("MCP_ADOPT_FAILED", parsed.error.issues[0]?.message ?? "invalid declaration");
			const disable = writeManagedIds(entry.declaredIn, [...managedIds(entry.declaredIn), entry.rowId]);
			if (!disable.ok) return this.adoptFailure("MCP_ADOPT_FAILED", `无法写入 ${entry.declaredIn}：${disable.error}`);
			await this.refreshDeclared(false);
			const released = await this.waitForRelease(serverName, 5e3);
			if (!released) {
				// The composition still owns the name: mounting now would collide
				// in the tool registry and roll one side back. Keep the disable
				// block and record the managed row WITHOUT mounting it — the next
				// boot applies the block and mounts this row, so the takeover
				// completes without a conflict and without losing the intent.
				await table.put(rowId, parsed.data);
				await this.refreshDeclared(false);
				return {
					ok: true,
					server: await this.view(rowId, this.requireTable().get(rowId) ?? parsed.data),
					pendingRestart: true,
					warning: "当前 profile 的 patch 热重载没有提交停用块，因此仍由声明行提供工具；已登记接管，重启 dsh 后由插件挂载该服务器。"
				};
			}
			await table.put(rowId, parsed.data);
			await this.serialize(rowId, () => this.reconcileMount(rowId));
			const phase = await this.settleMount(rowId, 3e3);
			if (phase === "failed") {
				const reason = this.mounts.get(rowId)?.error ?? "mount failed";
				await this.revertAdopt(entry, rowId);
				return this.adoptFailure("MCP_ADOPT_FAILED", `${reason}（已还原声明行）`);
			}
			const row = this.requireTable().get(rowId) ?? parsed.data;
			const toolPrefix = `mcp__${serverName}__`;
			const liveTools = this.toolDefinitions().some((schema) => schema.name.startsWith(toolPrefix));
			// A mounted server that registers no tool is usually one that still
			// needs authorization, or whose connection failed: the row is the
			// user's now, so say so instead of silently looking healthy.
			const warning = liveTools ? void 0 : "已接管，但该服务器当前没有注册工具（可能需要 OAuth 授权或连接失败）；可在本页测试连接。";
			return {
				ok: true,
				server: await this.view(rowId, row),
				...warning === void 0 ? {} : { warning }
			};
		}
		/** Undo a failed takeover: restore the declaration and stop the mount. */
		async revertAdopt(entry, rowId) {
			const remaining = managedIds(entry.declaredIn).filter((id) => id !== entry.rowId);
			writeManagedIds(entry.declaredIn, remaining);
			await this.disposeMount(rowId);
			const current = this.requireTable().get(rowId);
			if (current !== void 0) await this.requireTable().put(rowId, {
				...current,
				enabled: false,
				origin: "cordis",
				stale: false
			});
			await this.refreshDeclared(false);
		}
		/**
		* Give one adopted server back to its declaration: restore the patch row
		* (the composition mounts it again) and drop the managed row.
		* @param request - the adopted server's `serverName`.
		* @returns success, or an explicit failure.
		*/
		async release(request) {
			const serverName = typeof request?.serverName === "string" ? request.serverName : "";
			const table = this.requireTable();
			const found = [...table.entries()].find(([, row]) => row.serverName === serverName && row.origin === "plugin" && String(row.id).startsWith("cordis:"));
			if (found === void 0) return this.adoptFailure("MCP_RELEASE_FAILED", `no adopted server named "${serverName}"`);
			const [rowId, row] = found;
			if (typeof row.declaredIn !== "string") return this.adoptFailure("MCP_RELEASE_FAILED", "该行没有声明来源，无法还原");
			const targetId = row.declaredRowId ?? rowId.replace(/^cordis:/, "");
			const write = writeManagedIds(row.declaredIn, managedIds(row.declaredIn).filter((id) => id !== targetId));
			if (!write.ok) return this.adoptFailure("MCP_RELEASE_FAILED", `无法写入 ${row.declaredIn}：${write.error}`);
			await this.serialize(rowId, async () => {
				await this.disposeMount(rowId);
			});
			await table.delete(rowId);
			// The declaration is live again: re-read it and let the composition
			// own the mount (the mirror row is re-imported by the same pass). A
			// profile whose hot reload does not commit needs a restart for that,
			// so report it rather than silently dropping the tools.
			await this.refreshDeclared();
			const restored = await this.waitForTools(serverName, 5e3);
			// The composition cannot authenticate a declaration that needs OAuth
			// or a `${VAR}` placeholder: giving the mount back means losing the
			// tools until it is taken over again, so say that instead of leaving
			// the page on a silent forever-connecting row.
			const declaration = this.declaredServers.find((item) => item.serverName === serverName);
			const needsPlugin = declaration !== void 0 && this.declarationNeedsPlugin(declaration.transport, declaration.headers);
			return {
				ok: true,
				...needsPlugin
					? { warning: "已释放，但该声明需要插件认证（OAuth 或 ${VAR} 占位符），组合连不上它：工具会消失，建议重新「接管」。" }
					: restored ? {} : { warning: "声明行已恢复，但当前 profile 的 patch 热重载没有提交：重启 dsh 后该服务器才会重新挂载。" }
			};
		}
		/**
		* Keep stored mounts consistent with the declarative layer, which owns
		* the name: a stored row shadowed by a declaration is unmounted, and a
		* stored row that is no longer shadowed mounts again.
		*/
		reconcileDeclared() {
			if (this.table === void 0) return;
			for (const [id, row] of this.table.entries()) {
				const declared = this.declaredBy(row.serverName) !== void 0;
				const mounted = this.mounts.has(id);
				if (declared && mounted) this.serialize(id, async () => {
					await this.disposeMount(id);
				});
				else if (!declared && row.enabled && !mounted) this.serialize(id, () => this.reconcileMount(id));
			}
		}
		/** Build the client-facing projection of one declared server. */
		declaredView(entry) {
			const prefix = `mcp__${entry.serverName}__`;
			const tools = this.toolDefinitions().map((schema) => schema.name).filter((name) => name.startsWith(prefix));
			const needsPlugin = this.declarationNeedsPlugin(entry.transport, entry.headers);
			// A declaration the composition cannot authenticate (OAuth, or a
			// placeholder header it cannot substitute) never registers tools:
			// report that instead of a perpetual "connecting".
			const phase = entry.enabled
				? tools.length > 0 ? "live" : needsPlugin ? "failed" : "mounting"
				: "stopped";
			return {
				id: `cordis:${entry.rowId ?? entry.serverName}`,
				serverName: entry.serverName,
				transport: entry.transport,
				enabled: entry.enabled,
				command: entry.command,
				args: entry.args,
				cwd: entry.cwd,
				url: entry.url,
				headers: entry.headers,
				env: entry.env,
				toolCallTimeoutMs: entry.toolCallTimeoutMs,
				failOnStartupError: entry.failOnStartupError,
				needsPlugin,
				status: {
					phase,
					tools,
					...(phase === "failed" ? { error: "组合无法认证该声明（需要 OAuth 或 ${VAR} 占位符解析）：请点「接管」，否则不会有工具" } : {})
				},
				source: "cordis",
				readOnly: true,
				// This entry is shown straight from the patch file: it had no
				// importable mirror (a `!!js` value, or an invalid record).
				imported: false,
				// Taking over needs a patch id to disable and a resolvable value.
				adoptable: entry.rowId !== void 0 && !entry.hasJsExpr,
				...entry.hasJsExpr ? { skipReason: "js-expression" } : {},
				declaredIn: entry.declaredIn,
				layer: entry.layer,
				// A declaration cannot carry an OAuth provider: the client
				// package authenticates with static config only. Flag the
				// streamable-http rows without a static Authorization header so
				// the Settings page can explain why authorization never starts.
				...entry.transport === "streamable-http" && !entry.headers.some((header) => header.name.toLowerCase() === "authorization") ? { oauthHint: true } : {}
			};
		}
		/**
		* Whether a declaration can only work while this manager owns the mount:
		* the composition's client has no OAuth provider and no placeholder
		* substitution, so either trait makes a bare declaration tool-less.
		* @param transport - the declaration's transport.
		* @param headers - the declaration's headers.
		* @returns true when the declaration needs the plugin to authenticate.
		*/
		declarationNeedsPlugin(transport, headers) {
			if (transport === "streamable-http" && !headers.some((header) => header.name.toLowerCase() === "authorization")) return true;
			const envNames = this.envTable === void 0 ? [] : [...this.envTable.keys()];
			return headers.some((header) => placeholderName(header.value, envNames) !== void 0);
		}
		/** Resolve the full env map for one row: plain values plus credentials. */
		async resolveEnv(row) {
			const env = {};
			for (const entry of row.env) if (entry.secret) {
				const hit = await this.ctx.credentials.resolve(secretRef(row.id, entry.name));
				if (hit !== void 0) env[entry.name] = hit.value;
			} else if (entry.value !== void 0) env[entry.name] = entry.value;
			return env;
		}
		/**
		* Resolve the process-level env map. The process environment wins: a
		* variable present in process.env is used verbatim (by the same name);
		* otherwise the stored value (secret from credentials, plain from the
		* table) is used as a fallback. The map feeds every stdio child process's
		* environment and every `streamable-http` header substitution.
		*/
		async resolveGlobalEnv() {
			const env = {};
			for (const [name, row] of this.requireEnvTable().entries()) {
				if (process.env[name] !== void 0) {
					env[name] = process.env[name];
					continue;
				}
				if (row.secret) {
					const hit = await this.ctx.credentials.resolve(globalEnvRef(name));
					if (hit !== void 0) env[name] = hit.value;
				} else if (row.value !== void 0 && row.value.length > 0) {
					env[name] = row.value;
				}
			}
			return env;
		}
		/** Map a server spec + resolved env to the mcp-client plugin config. */
		toClientConfig(spec, env, globalEnv) {
			if (spec.transport === "stdio") return {
				transport: "stdio",
				serverName: spec.serverName,
				command: spec.command,
				args: [...spec.args],
				cwd: spec.cwd,
				// Process-level env vars reach the child too — the parent process
				// environment is not a channel (dsh-mcp-client merges the spec env
				// over a parent env scrubbed of credential-shaped names, so
				// `TAVILY_API_KEY` never survives inheritance). Per-server env
				// keeps priority over the process-level value.
				env: {
					...globalEnv,
					...env
				},
				toolCallTimeoutMs: spec.toolCallTimeoutMs,
				failOnStartupError: spec.failOnStartupError
			};
			return {
				transport: "streamable-http",
				serverName: spec.serverName,
				url: spec.url,
				// Header values support `${ENV}` placeholders and bare variable
				// names resolved from the server's env (including secrets), the
				// process-level env table, or the process environment.
				headers: Object.fromEntries(spec.headers.map((header) => [header.name, interpolateEnv(header.value, env, globalEnv)])),
				toolCallTimeoutMs: spec.toolCallTimeoutMs,
				failOnStartupError: spec.failOnStartupError
			};
		}
		/**
		* Whether one stored server asks for an OAuth provider. The switch is
		* explicit (`oauth: true`, set in the settings form): a server that
		* authenticates with static headers must never be guessed into OAuth,
		* because a 401 from it is not a challenge and starting the
		* authorization-code flow for it only opens the browser forever.
		* stdio never needs the provider.
		* @param row - the stored definition (or the submitted spec).
		* @returns true when OAuth (authorization-code + PKCE) should be enabled.
		*/
		wantsOAuthProvider(row) {
			return row?.transport === "streamable-http" && row.oauth === true;
		}
		/**
		* Claim the one automatic browser authorization this process allows per
		* server. Without it a server whose 401 can never be satisfied by the
		* authorization-code flow (or whose token keeps being rejected) reopens
		* the browser on every mount and reconnect; later attempts surface the
		* authorization link instead, and `test` still opens the browser because
		* the user asked for it.
		* @param serverName - the server the provider belongs to.
		* @returns true when this process may open the browser automatically.
		*/
		claimAutoBrowser(serverName) {
			if (this.autoBrowserOpened.has(serverName)) return false;
			this.autoBrowserOpened.add(serverName);
			return true;
		}
		/**
		* Give stored rows that completed an OAuth flow before the explicit
		* switch existed their provider back (`oauth: true`). The switch replaced
		* a header heuristic, so a row with stored OAuth credentials really does
		* need authorization; rows without them stay off and stop opening the
		* browser for a flow that can never succeed.
		*/
		async migrateOAuthFlags() {
			const table = this.requireTable();
			for (const [id, row] of table.entries()) {
				if (row === null || typeof row !== "object" || row.oauth === true || row.origin === "cordis" || typeof row.serverName !== "string" || row.serverName.length === 0) continue;
				let configured = false;
				for (const ref of oauthCredentialRefs(row.serverName)) {
					try {
						if ((await this.ctx.credentials.describe(ref)).configured) {
							configured = true;
							break;
						}
					} catch {
						/* an absent credential document is not an error */
					}
				}
				if (!configured) continue;
				const parsed = mcpServerRowSchema.safeParse({
					...row,
					oauth: true
				});
				if (!parsed.success) continue;
				await table.put(id, parsed.data);
				this.ctx.logger.info(`mcp-manager: "${row.serverName}" keeps OAuth (stored credentials) after the explicit switch`);
			}
		}
		/**
		* Mount one server's mcp-client instance without awaiting activation, so a
		* hung server cannot block a Remote call. The mount entry's phase flips via
		* the fiber settlement callbacks.
		* @param id - Server id.
		* @param row - The stored definition.
		*/
		mount(id, row) {
			this.serialize(id, async () => {
				this.everMounted.add(id);
				await this.disposeMount(id);
				const entry = {
					phase: "mounting",
					error: void 0,
					/** True when the mount only failed because the user still has to authorize. */
					oauthRequired: false
				};
				this.mounts.set(id, entry);
				let handle;
				try {
					const env = await this.resolveEnv(row);
					const globalEnv = await this.resolveGlobalEnv();
					const config = this.toClientConfig(row, env, globalEnv);
					const usesOAuth = this.wantsOAuthProvider(row);
					if (usesOAuth && config.transport === "streamable-http") {
						const kept = withoutAuthorization(config.headers);
						if (Object.keys(kept).length !== Object.keys(config.headers).length) {
							this.ctx.logger?.warn?.(`mcp-manager(${id}): oauth is enabled, so the manual Authorization header on ${row.serverName} is ignored — the OAuth token owns that header`);
						}
						config.headers = kept;
					}
					// The OAuth switch is explicit per server (`oauth: true`), and
					// automatic browser authorization happens at most once per
					// server per process: later attempts surface the
					// authorization link instead of opening the browser again.
					// Tokens are keyed by serverName, so a test-connection
					// authorization is reused by the mount.
					const authProvider = usesOAuth
						? createOAuthProvider(row.serverName, this.ctx, {
							allowBrowser: this.allowBrowserOnMount && this.claimAutoBrowser(row.serverName),
							serverUrl: row.url,
							// The mcp-client wrapper replaces the thrown error, so
							// record the pending authorization here: the settings page
							// then shows "waiting for authorization" (plus the button)
							// instead of a red mount failure.
							onAuthorizationRequired: () => {
								entry.oauthRequired = true;
							}
						})
						: void 0;
					handle = this.ctx.plugin(MCP_CLIENT_PLUGIN, { ...config, ...authProvider === void 0 ? {} : { authProvider } });
				} catch (error) {
					entry.phase = "failed";
					entry.error = errorText(error);
					this.lastMountError = entry.error;
					// The provider may already have flagged the pending
					// authorization (it knows before the error gets wrapped);
					// never clear that here.
					entry.oauthRequired = entry.oauthRequired || isOAuthRequired(error);
					this.ctx.logger.error(`mcp-manager(${id}): mount failed: ${entry.error}`);
					this.recoverExpiredAuthorization(id, row.serverName, entry, error);
					return;
				}
				entry.handle = handle;
				handle.await().then(() => {
					entry.phase = "live";
					entry.error = void 0;
					entry.oauthRequired = false;
				}, (error) => {
					entry.phase = "failed";
					entry.error = errorText(error);
					this.lastMountError = entry.error;
					entry.oauthRequired = entry.oauthRequired || isOAuthRequired(error);
					this.ctx.logger.error(`mcp-manager(${id}): mount failed: ${entry.error}`);
					this.recoverExpiredAuthorization(id, row.serverName, entry, error);
				});
			});
		}
		/**
		* Recover from a dead refresh token: the stored credential can never work
		* again, so drop it and make the page offer a fresh authorization instead
		* of a refresh that keeps failing the same way.
		*
		* A retry happens at most once per server per process — a server that
		* fails again after a clean re-authorization must not loop.
		* @param id - managed server id.
		* @param serverName - name the tokens are keyed by.
		* @param entry - live mount record whose status the page reads.
		* @param error - the failure.
		*/
		recoverExpiredAuthorization(id, serverName, entry, error) {
			if (!isExpiredAuthorizationError(error)) return;
			entry.oauthRequired = true;
			entry.error = hostText(this.ctx, "oauthExpiredHint", { serverName });
			this.ctx.logger.warn(`mcp-manager(${id}): stored OAuth credential was rejected (${errorText(error)}); cleared it, re-authorization required`);
			void clearStoredTokens(serverName, this.ctx).then(() => {
				// Clearing the tokens already makes the page show the authorize
				// button; remounting once also lets the core start a fresh flow
				// (or publish the pending authorization link) without a click.
				const retried = this.expiredRetries ??= /* @__PURE__ */ new Set();
				if (retried.has(id)) return;
				retried.add(id);
				this.serialize(id, () => this.reconcileMount(id));
			}, () => {});
		}
		/** Stop and forget one live mount. */
		async disposeMount(id) {
			const entry = this.mounts.get(id);
			if (entry === void 0) return;
			this.mounts.delete(id);
			if (entry.handle !== void 0) await entry.handle.dispose();
		}
		/** Dispose every live mount (domain teardown). */
		async teardownAll() {
			const ids = [...this.mounts.keys()];
			for (const id of ids) await this.disposeMount(id);
		}
		/**
		* Stop the current mount and start one from the stored row, when enabled.
		*
		* A `mcp__<server>__` tool set that exists WITHOUT a local mount entry
		* belongs to a composition-declared client, so mounting here would
		* collide in the tool registry and roll one side back. That happens when
		* a declaration's disable block is written but the patch hot reload did
		* not commit; the caller waits and reports it instead.
		*/
		async reconcileMount(id) {
			const row = this.requireTable().get(id);
			// A mirror row is owned by the composition (`origin: "cordis"`): it is
			// never mounted here, whether or not a declaration currently shadows it.
			if (row === void 0 || !row.enabled || row.origin === "cordis" || this.declaredBy(row.serverName) !== void 0) {
				await this.disposeMount(id);
				return;
			}
			// Tools with no local mount are foreign ONLY when this manager never
			// mounted this id: right after a disable/enable cycle its own
			// previous client may still be unregistering.
			if (!this.mounts.has(id) && !this.everMounted.has(id) && this.serverHasTools(row.serverName)) {
				await this.disposeMount(id);
				return;
			}
			await this.disposeMount(id);
			// Registering a second client under the same name while the old
			// registration is still live makes the new generation roll back, so
			// wait for our previous tools to disappear first.
			if (this.serverHasTools(row.serverName)) await this.waitForTools(row.serverName, 2e3, false);
			this.mount(id, row);
		}
		/**
		* One diagnostic line for "why does the list look empty": the registry
		* error (when the read itself failed), the visible tool count, and the
		* mount phases the plugin believes it has. Cheap enough to render on a
		* miss, and the only signal a user can copy out of a broken install.
		* @returns a compact diagnostic string.
		*/
		registryDiagnosis() {
			const phases = [...this.mounts.values()].map((mount) => mount.phase ?? "unknown");
			const tally = new Map();
			for (const phase of phases) tally.set(phase, (tally.get(phase) ?? 0) + 1);
			const servers = [...tally].map(([phase, count]) => `${phase}:${count}`).join(" ") || "none";
			const view = this.agentToolView?.stats?.();
			const parts = [
				`registry=${this.lastRegistryError ?? "ok"}`,
				...(this.agentViewError === void 0 ? [] : [`viewError=${this.agentViewError}`]),
				...(view === void 0 ? [] : [`view=${view.ready ? `${view.agents}a/${view.allowed}r` : "pending"}${view.lastError === void 0 ? "" : `(${view.lastError})`}`]),
				`mounts=${this.mounts.size}(${servers})`,
				...(this.lastMountError === void 0 ? [] : [`mountError=${this.lastMountError}`])
			];
			return `诊断：${parts.join(" · ")}`;
		}
		/**
		* Every tool definition this scope can see.
		*
		* DSH 0.3.0 replaced `tools.schemas()` with `getAll(scope)`, whose entries
		* are the definitions themselves; 0.2.x only has `schemas()`. Keeping the
		* read in one place is what lets one build serve both versions.
		* @param scope - optional viewing scope (an Agent); omitted reads the unscoped view.
		* @returns tool definitions, or an empty list when the registry is unavailable.
		*/
		toolDefinitions(scope) {
			const tools = this.ctx.tools;
			if (typeof tools?.getAll === "function") {
				try {
					this.lastRegistryError = void 0;
					return tools.getAll(scope) ?? [];
				} catch (error) {
					this.lastRegistryError = `${errorText(error)}`;
					this.ctx.logger?.warn?.(`mcp-manager: tool registry unreadable (${this.lastRegistryError})`);
					return [];
				}
			}
			if (typeof tools?.schemas === "function") return tools.schemas() ?? [];
			return [];
		}
		/** Whether a server name currently serves any `mcp__<name>__` tool. */
		serverHasTools(serverName) {
			const prefix = `mcp__${serverName}__`;
			return this.toolDefinitions().some((schema) => schema.name.startsWith(prefix));
		}
		/** Build the client-facing projection of one stored row. */
		async view(id, row) {
			const mount = this.mounts.get(id);
			const mirror = row.origin === "cordis";
			const prefix = `mcp__${row.serverName}__`;
			const tools = this.toolDefinitions().map((schema) => schema.name).filter((name) => name.startsWith(prefix));
			const env = [];
			for (const entry of row.env) {
				const configured = entry.secret ? (await this.ctx.credentials.describe(secretRef(id, entry.name))).configured : (entry.value ?? "").length > 0;
				env.push({
					name: entry.name,
					secret: entry.secret,
					configured,
					// Non-secret values round-trip through the JSON editor; secret
					// values stay in the credentials document (blank keeps them).
					...entry.secret ? {} : { value: entry.value ?? "" }
				});
			}
			const mirrorNeedsPlugin = mirror ? this.declarationNeedsPlugin(row.transport, row.headers) : false;
			// OAuth state of a managed row: the settings page can show the
			// authorization button/badge without a second round trip, and a mount
			// that only waits for authorization is not rendered as a defect.
			const oauthState = !mirror && row.oauth === true ? await oauthTokenStatus(row.serverName, this.ctx) : void 0;
			// A credential that dies silently is the worst failure mode: show its
			// expiry (static JWT) or last refresh (OAuth) so the page can count down.
			const token = oauthState !== void 0
				? {
					kind: "oauth",
					...(oauthState.expiresAt === void 0 ? {} : { expiresAt: oauthState.expiresAt }),
					...(oauthState.lastRefreshAt === void 0 ? {} : { lastRefreshAt: oauthState.lastRefreshAt })
				}
				: !mirror ? staticTokenInfo(row) : void 0;
			return {
				id,
				serverName: row.serverName,
				transport: row.transport,
				enabled: row.enabled,
				command: row.command,
				args: [...row.args],
				cwd: row.cwd,
				url: row.url,
				headers: row.headers.map((header) => ({
					name: header.name,
					value: header.value
				})),
				env,
				toolCallTimeoutMs: row.toolCallTimeoutMs,
				failOnStartupError: row.failOnStartupError,
				...(mirror ? {} : { oauth: row.oauth === true }),
				...(oauthState === void 0 ? {} : { oauthAuthorized: oauthState.authorized }),
				...(token === void 0 ? {} : { token }),
				...(token === void 0 ? {} : { token }),
				...(mirrorNeedsPlugin ? { needsPlugin: true } : {}),
				status: {
					// A mirror never mounts here: its phase follows the declaration
					// (the composition mounts the server), not a local mount entry.
					// A declaration the composition cannot authenticate never
					// registers tools, so it reads as failed, not as "connecting".
					phase: mirror
						? row.enabled && !row.stale
							? tools.length > 0 ? "live" : mirrorNeedsPlugin ? "failed" : "mounting"
							: "stopped"
						// An enabled server that has no mount entry yet (or whose entry was
						// dropped after a failed/aborted mount) must not read as
						// "not enabled": that is the contradictory state reported on
						// trip-test — the badge said 未启用 while the toggle offered
						// 禁用, because the row was enabled but the mount was gone.
						: mount?.phase ?? (row.enabled ? "mounting" : "stopped"),
					tools,
					...(mount?.error === void 0 ? {} : { error: mount.error }),
					...(mount?.oauthRequired === true ? { oauthRequired: true } : {}),
					...(mirror && mirrorNeedsPlugin && tools.length === 0 && row.enabled ? { error: "组合无法认证该声明（需要 OAuth 或 ${VAR} 占位符解析）：请点「接管」，否则不会有工具" } : {})
				},
				source: mirror ? "cordis" : "plugin",
				...mirror ? {
					readOnly: true,
					adoptable: typeof row.declaredRowId === "string",
					...(row.declaredIn === void 0 ? {} : { declaredIn: row.declaredIn }),
					...(row.stale ? { stale: true } : {}),
					...(row.transport === "streamable-http" && !row.headers.some((header) => header.name.toLowerCase() === "authorization") ? { oauthHint: true } : {})
				} : {
					// An adopted row is a managed row that a patch layer declared
					// before this manager took the mount over: it can be given back.
					...typeof row.declaredIn === "string" && String(row.id).startsWith("cordis:") ? { adopted: true } : {},
					// Registered takeover whose disable block has not been applied
					// yet (the hot reload did not commit): the declaring client
					// still serves this name, so the manager must not mount.
					...row.enabled && mount === void 0 && tools.length > 0 && typeof row.declaredIn === "string" ? { pendingTakeover: true } : {},
					// A patch-layer row owns this name, so the composition mounts it
					// and this stored row stays unmounted (declarations win).
					...this.declaredBy(row.serverName) === void 0 ? {} : { conflict: true }
				}
			};
		}
		/** A not-found failure for one id. */
		notFound(id) {
			return {
				code: "MCP_SERVER_NOT_FOUND",
				message: `no managed MCP server with id "${id}"`
			};
		}
		/**
		* Read every stored definition plus every Cordis-declared server, each
		* with its live status. Declared rows are read-only for this manager:
		* the composition mounts them, so listing them here is a view, not an
		* ownership claim.
		* @returns the current server list and the patch-layer diagnostics.
		*/
		async list() {
			await this.refreshDeclared();
			const table = this.requireTable();
			const servers = [];
			const storedNames = /* @__PURE__ */ new Set();
			for (const [id, row] of table.entries()) {
				storedNames.add(row.serverName);
				servers.push(await this.view(id, row));
			}
			// A declaration that could not be imported (a `!!js` value, or an
			// invalid record) is shown straight from the patch file; an imported
			// one is already represented by its mirror row above.
			for (const entry of this.declaredServers) if (!storedNames.has(entry.serverName)) servers.push(this.declaredView(entry));
			return {
				ok: true,
				servers,
				declared: {
					layers: this.declaredLayers,
					warnings: [...this.declaredWarnings, ...this.importWarnings]
				}
			};
		}
		/**
		* Create or replace one server definition and reconcile its live mount.
		* Secret env values are written to the credentials document; a secret entry
		* with no submitted value keeps the stored one.
		* @param request - Server id (existing) or absent (create) plus the definition and env rows.
		* @returns the updated server view or an explicit failure.
		*/
		async upsert(request) {
			const table = this.requireTable();
			try {
				validateServerInput(request.server, request.env ?? []);
			} catch (error) {
				if (error instanceof McpServerValidationError) return {
					ok: false,
					error: {
						code: "MCP_INVALID_SPEC",
						message: error.message
					}
				};
				throw error;
			}
			if (request.id !== void 0 && table.get(request.id) === void 0) return {
				ok: false,
				error: this.notFound(request.id)
			};
			const id = request.id ?? mintServerId(new Set(table.keys()));
			for (const [otherId, row] of table.entries()) if (otherId !== id && row.serverName === request.server.serverName) return {
				ok: false,
				error: {
					code: "MCP_SERVER_NAME_CONFLICT",
					message: `serverName "${request.server.serverName}" is already used by another managed server`
				}
			};
			const previous = table.get(id);
			// The settings form no longer edits env (process-level env vars are
			// managed separately); when env is not submitted, keep the stored
			// env untouched. The JSON editor still submits env to replace it.
			const envInputs = request.env === void 0
				? (previous?.env ?? []).map((entry) => ({ ...entry }))
				: request.env;
			await this.applyEnv(id, previous, envInputs);
			const row = toServerRow(id, request.server, envInputs, previous);
			await table.put(id, row);
			await this.serialize(id, () => this.reconcileMount(id));
			return {
				ok: true,
				server: await this.view(id, row)
			};
		}
		/**
		* Persist env values for one server: set new secret values (suppressing the
		* restart echo of our own writes), unset secrets whose rows were removed.
		* @param id - Server id.
		* @param previous - Previously stored row, when one exists.
		* @param inputs - The submitted env rows.
		*/
		async applyEnv(id, previous, inputs) {
			const previousSecrets = new Set((previous?.env ?? []).filter((entry) => entry.secret).map((entry) => entry.name));
			const currentSecrets = new Set(inputs.filter((entry) => entry.secret).map((entry) => entry.name));
			for (const name of previousSecrets) if (!currentSecrets.has(name)) await this.ctx.credentials.unset(secretRef(id, name));
			this.suppressRestart.add(id);
			try {
				for (const entry of inputs) {
					if (!entry.secret || entry.value === void 0 || entry.value.length === 0) continue;
					await this.ctx.credentials.set(secretRef(id, entry.name), entry.value);
				}
			} finally {
				this.suppressRestart.delete(id);
			}
		}
		/**
		* Delete one server definition, stop its mount, and unset its secret refs.
		* Named `delete` (wire `mcpManager/delete`): the Remote namespace service
		* base class already owns a `remove` method for uninstalling methods, so a
		* Remote method named `remove` conflicts with it.
		* @param request - Server id to remove.
		* @returns success, or not-found when the id is unknown.
		*/
		async delete(request) {
			const table = this.requireTable();
			const row = table.get(request.id);
			if (row === void 0) return {
				ok: false,
				error: this.notFound(request.id)
			};
			await this.serialize(request.id, async () => {
				await this.disposeMount(request.id);
				await table.delete(request.id);
			});
			this.everMounted.delete(request.id);
			for (const entry of row.env) if (entry.secret) await this.ctx.credentials.unset(secretRef(request.id, entry.name));
			return { ok: true };
		}
		/**
		* Replace the whole server list from one JSON document (JSON editor
		* path). Entries are matched by serverName: listed ones are created or
		* updated, existing servers absent from the document are removed.
		* Secret env values are never submitted back — a blank value keeps the
		* stored one (same semantics as a single upsert).
		* @param request - The full desired server list.
		* @returns change counts plus the refreshed server list, or a failure.
		*/
		async upsertJson(request) {
			const items = request?.servers;
			if (!Array.isArray(items) || items.length === 0) {
				return {
					ok: false,
					error: {
						code: "MCP_INVALID_SPEC",
						message: "servers must be a non-empty array of { server, env } entries"
					}
				};
			}
			const table = this.requireTable();
			// Normalize and validate every entry up front so a bad document
			// never partially applies.
			const normalized = [];
			const seen = /* @__PURE__ */ new Set();
			for (const item of items) {
				if (item === null || typeof item !== "object" || item.server === null || typeof item.server !== "object") {
					return {
						ok: false,
						error: {
							code: "MCP_INVALID_SPEC",
							message: "each entry must be an object with a server definition"
						}
					};
				}
				const env = Array.isArray(item.env) ? item.env : [];
				const spec = {
					serverName: item.server.serverName,
					transport: item.server.transport,
					enabled: item.server.enabled !== false,
					command: typeof item.server.command === "string" ? item.server.command : "",
					args: Array.isArray(item.server.args) ? item.server.args : [],
					cwd: typeof item.server.cwd === "string" ? item.server.cwd : "",
					url: typeof item.server.url === "string" ? item.server.url : "",
					headers: normalizeHeaders(item.server.headers),
					toolCallTimeoutMs: Number.isInteger(item.server.toolCallTimeoutMs) ? item.server.toolCallTimeoutMs : 60e3,
					failOnStartupError: item.server.failOnStartupError !== false,
					oauth: item.server.oauth === void 0 ? void 0 : item.server.oauth === true
				};
				try {
					validateServerInput(spec, env);
				} catch (error) {
					if (error instanceof McpServerValidationError) return {
						ok: false,
						error: {
							code: "MCP_INVALID_SPEC",
							message: `${spec.serverName}: ${error.message}`
						}
					};
					throw error;
				}
				if (seen.has(spec.serverName)) return {
					ok: false,
					error: {
						code: "MCP_SERVER_NAME_CONFLICT",
						message: `duplicate serverName "${spec.serverName}" in the JSON document`
					}
				};
				seen.add(spec.serverName);
				normalized.push({ server: spec, env });
			}
			const byName = /* @__PURE__ */ new Map();
			for (const [id, row] of table.entries()) byName.set(row.serverName, { id, row });
			let added = 0;
			let updated = 0;
			let skipped = 0;
			for (const { server, env } of normalized) {
				const existing = byName.get(server.serverName);
				// A mirror belongs to the composition: a JSON document must not turn
				// a read-only declaration into a managed duplicate of the same name
				// (that is what taking over is for).
				if (existing?.row.origin === "cordis") {
					skipped += 1;
					this.ctx.logger.warn(`mcp-manager: JSON document skipped declared server "${server.serverName}"`);
					continue;
				}
				const id = existing?.id ?? mintServerId(new Set(table.keys()));
				await this.applyEnv(id, existing?.row, env);
				const row = toServerRow(id, server, env, existing?.row);
				await table.put(id, row);
				await this.serialize(id, () => this.reconcileMount(id));
				if (existing === void 0) added += 1;
				else updated += 1;
			}
			let removed = 0;
			for (const [id, row] of table.entries()) {
				if (seen.has(row.serverName)) continue;
				// Rows the composition owns (mirrors) or that came from a taken-over
				// declaration are managed by the declaration flow, never by a JSON
				// document that happens to omit them: removing one here would leave
				// the disable block installed with nothing mounting the server.
				if (row.origin === "cordis" || row.declaredIn !== void 0) {
					skipped += 1;
					continue;
				}
				await this.serialize(id, async () => {
					await this.disposeMount(id);
					await table.delete(id);
				});
				this.everMounted.delete(id);
				for (const entry of row.env) if (entry.secret) await this.ctx.credentials.unset(secretRef(id, entry.name));
				removed += 1;
			}
			const listed = await this.list();
			return {
				ok: true,
				added,
				updated,
				removed,
				skipped,
				servers: listed.servers
			};
		}
		/**
		* Read the process-level environment variables. The process environment
		* wins for display: a variable present in process.env is shown by that
		* value; otherwise the stored value (secret from credentials, plain from
		* the table) is shown/used as the fallback.
		* @returns the current process-level env rows.
		*/
		async envList() {
			const table = this.requireEnvTable();
			const vars = [];
			for (const [name, row] of table.entries()) {
				const procValue = process.env[name];
				if (row.secret) {
					const configured = procValue !== void 0
						? procValue.length > 0
						: (await this.ctx.credentials.describe(globalEnvRef(name))).configured;
					vars.push({ name, secret: true, configured });
				} else if (procValue !== void 0) {
					vars.push({ name, secret: false, configured: procValue.length > 0, value: procValue });
				} else {
					vars.push({ name, secret: false, configured: (row.value ?? "").length > 0, value: row.value ?? "" });
				}
			}
			return { ok: true, vars };
		}
		/**
		* Replace the whole process-level env table from one submission. Secret
		* values go to the credentials document; a blank secret value keeps the
		* stored one. Stored values are fallbacks — process.env wins at
		* substitution/display time.
		* @param request - The full desired process-level env rows.
		* @returns the refreshed env list, or a failure.
		*/
		async envSet(request) {
			const inputs = request?.vars;
			if (!Array.isArray(inputs)) {
				return {
					ok: false,
					error: {
						code: "MCP_INVALID_SPEC",
						message: "vars must be an array of { name, secret, value? }"
					}
				};
			}
			const table = this.requireEnvTable();
			const names = /* @__PURE__ */ new Set();
			for (const entry of inputs) {
				if (!envVarNameSchema.safeParse(entry?.name).success) {
					return {
						ok: false,
						error: {
							code: "MCP_INVALID_SPEC",
							message: `environment variable name '${String(entry?.name ?? "")}' must be a POSIX identifier`
						}
					};
				}
				if (names.has(entry.name)) {
					return {
						ok: false,
						error: {
							code: "MCP_INVALID_SPEC",
							message: `duplicate environment variable '${entry.name}'`
						}
					};
				}
				names.add(entry.name);
			}
			// Unset secrets no longer present.
			for (const [name, row] of table.entries()) if (row.secret && !names.has(name)) await this.ctx.credentials.unset(globalEnvRef(name));
			// Rewrite the table and secrets.
			for (const name of [...table.entries()].map(([key]) => key)) await table.delete(name);
			for (const entry of inputs) {
				if (entry.secret === true && entry.value !== void 0 && entry.value.length > 0) {
					await this.ctx.credentials.set(globalEnvRef(entry.name), entry.value);
				}
				await table.put(entry.name, {
					name: entry.name,
					secret: entry.secret === true,
					value: entry.secret === true ? "" : String(entry.value ?? "")
				});
			}
			const listed = await this.envList();
			return {
				ok: true,
				vars: listed.vars
			};
		}
		/**
		* Probe one server configuration without persisting or mounting anything.
		* Secret env values resolve from the submitted values, or from the stored
		* credentials when the request carries an existing server id.
		* @param request - The definition, env rows, and optional existing id.
		* @returns the probe outcome and elapsed time; probing a broken server is a
		* successful test call carrying a failure view.
		*/
		async test(request) {
			try {
				validateServerInput(request.server, request.env ?? []);
			} catch (error) {
				if (error instanceof McpServerValidationError) return {
					ok: true,
					probe: {
						ok: false,
						message: error.message
					},
					elapsedMs: 0
				};
				throw error;
			}
			const env = {};
			for (const entry of request.env ?? []) if (entry.secret) {
				if (entry.value !== void 0 && entry.value.length > 0) env[entry.name] = entry.value;
				else if (request.id !== void 0) {
					const hit = await this.ctx.credentials.resolve(secretRef(request.id, entry.name));
					if (hit !== void 0) env[entry.name] = hit.value;
				}
			} else if (entry.value !== void 0) env[entry.name] = entry.value;
			const startedAt = Date.now();
			// Test connection also supports OAuth: an OAuth-protected server
			// starts the authorization flow (tokens are keyed by serverName,
			// matching the mount path). The user asked for this probe, so a
			// server without the explicit switch still skips the provider — a
			// 401 from it reports an authentication failure instead of starting
			// a bogus flow.
			//
			// Test connection never opens the browser on its own any more: the
			// settings page owns an explicit "open the authorization page"
			// button, and a probe that needs authorization returns the pending
			// marker (plus the loopback listener the flow started) instead of
			// popping a tab or blocking for the interactive budget. The page then
			// polls oauthStatus every 5s and never renders a pre-authorization
			// failure.
			const globalEnv = await this.resolveGlobalEnv();
			const probeConfig = this.toClientConfig(request.server, env, globalEnv);
			if (this.wantsOAuthProvider(request.server) && probeConfig.transport === "streamable-http") probeConfig.headers = withoutAuthorization(probeConfig.headers);
			const probe = await probeConnection(probeConfig, {
				timeoutMs: this.probeTimeoutMs,
				...(this.wantsOAuthProvider(request.server)
					? { authProvider: createOAuthProvider(request.server.serverName, this.ctx, {
						serverUrl: request.server.url,
						allowBrowser: false
					}) }
					: {})
			});
			const elapsedMs = Date.now() - startedAt;
			return {
				ok: true,
				probe: probe.ok ? {
					ok: true,
					tools: probe.tools
				} : {
					ok: false,
					message: probe.message,
					...(probe.code === OAUTH_REQUIRED_CODE ? { oauthRequired: true } : {})
				},
				elapsedMs
			};
		}
		/**
		* Start (or reuse) one server's OAuth authorization flow and return the
		* authorization URL for the settings page's button. The browser is opened
		* by the caller, never here, so the tab follows the user's click; a mount
		* or an earlier click already listening for this server returns the same
		* URL.
		* @param request - The server name plus the draft URL, or the stored row id.
		* @returns the authorization URL, or an explicit failure.
		*/
		async oauthStart(request) {
			const serverName = typeof request?.serverName === "string" ? request.serverName.trim() : "";
			if (serverName.length === 0 || !serverNameSchema.safeParse(serverName).success) return {
				ok: false,
				error: {
					code: "MCP_OAUTH_INVALID",
					message: "oauthStart requires a valid serverName"
				}
			};
			let url = typeof request?.url === "string" ? request.url.trim() : "";
			if (url.length === 0 && typeof request?.id === "string") url = this.requireTable().get(request.id)?.url ?? "";
			try {
				const parsed = new URL(url);
				if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("non-http protocol");
			} catch {
				return {
					ok: false,
					error: {
						code: "MCP_OAUTH_INVALID",
						message: "oauthStart requires the server's absolute http(s) URL"
					}
				};
			}
			try {
				// A fresh attempt must not surface the previous flow's failure.
				clearAuthorizationResult(serverName);
				const authorizationUrl = await createToolAuthorizationUrl(serverName, this.ctx, url);
				// The click is the user's intent: open the system browser from
				// the host, where `open`/`xdg-open`/`start` works, instead of
				// relying on the shell's window.open policy. Best effort — the
				// page also renders the URL as a link.
				try {
					this.openAuthorizationPage(authorizationUrl);
				} catch (openError) {
					this.ctx.logger.warn(`mcp-manager: could not open the browser for "${serverName}": ${errorText(openError)}`);
				}
				return {
					ok: true,
					serverName,
					url: authorizationUrl
				};
			} catch (error) {
				return {
					ok: false,
					error: {
						code: "MCP_OAUTH_START_FAILED",
						message: errorText(error)
					}
				};
			}
		}
		/**
		* Poll one server's authorization state — the settings page calls this
		* every 5s while its flow is pending, instead of showing a failure before
		* the user authorized.
		* @param request - The server name.
		* @returns whether valid stored tokens exist, whether a callback listener is pending,
		* and the pending flow's authorization URL when there is one.
		*/
		async oauthStatus(request) {
			const serverName = typeof request?.serverName === "string" ? request.serverName.trim() : "";
			if (serverName.length === 0) return {
				ok: false,
				error: {
					code: "MCP_OAUTH_INVALID",
					message: "oauthStatus requires a serverName"
				}
			};
			const status = await oauthTokenStatus(serverName, this.ctx);
			const pending = hasPendingAuthorization(serverName);
			const authorizationUrl = pending ? pendingAuthorizationUrl(serverName) : void 0;
			// The last flow's failure (e.g. `access_denied` from the
			// authorization server, or a token exchange error), so the settings
			// page can say what happened instead of going quiet.
			const lastError = status.authorized ? void 0 : lastAuthorizationError(serverName);
			return {
				ok: true,
				serverName,
				authorized: status.authorized,
				pending,
				...(status.expiresAt === void 0 ? {} : { expiresAt: status.expiresAt }),
				...(authorizationUrl === void 0 ? {} : { url: authorizationUrl }),
				...(lastError === void 0 ? {} : { error: lastError })
			};
		}
		/**
		* Current display location of the management page. A stored choice wins;
		* otherwise the Config default applies (which itself defaults to the
		* left sidebar).
		* @returns the placement the browser half should render.
		*/
		/**
		* Normalize a stored prefs row into the in-memory mirror. Tolerant by
		* construction: this row is written by the browser and may be hand-edited,
		* and a malformed value must cost at most that one preference.
		* @param row - stored row, when the domain is available.
		*/
		applyPrefsRow(row) {
			const placement = toUiPlacement(row?.placement) ?? this.placementDefault;
			const pins = Array.isArray(row?.pins) ? row.pins.filter((name) => typeof name === "string" && name.length > 0) : [];
			const aliases = {};
			const rawAliases = row?.aliases;
			if (rawAliases !== null && typeof rawAliases === "object") for (const [server, words] of Object.entries(rawAliases)) {
				if (!Array.isArray(words)) continue;
				const cleaned = words.filter((word) => typeof word === "string" && word.trim().length > 0).map((word) => word.trim());
				if (cleaned.length > 0) aliases[server] = [...new Set(cleaned)];
			}
			this.uiPrefsState = {
				placement,
				pins: [...new Set(pins)],
				aliases
			};
			this.pinned = new Set(this.uiPrefsState.pins);
			this.toolAliases = new Map(Object.entries(aliases));
		}
		/** Re-read the durable row into the in-memory mirror (used at init). */
		reloadUiPrefs() {
			this.applyPrefsRow(this.uiTable?.get(UI_PREFS_KEY));
		}
		/**
		* Persist (or clear) one Session's server scope. Best effort: a failed
		* write costs the scope, never the management page.
		* @param sessionId - the Session the scope belongs to.
		* @param servers - server names, or undefined to remove the row.
		*/
		async persistSessionScope(sessionId, servers) {
			if (this.scopeTable === void 0) return;
			try {
				if (servers === void 0) await this.scopeTable.delete(sessionId);
				else await this.scopeTable.put(sessionId, {
					servers: [...servers],
					updatedAt: Date.now()
				});
			} catch (error) {
				this.ctx.logger.warn(`mcp-manager: per-Session scope not persisted (${errorText(error)})`);
			}
		}
		/** Slug of a preset name: the storage key, stable across whitespace edits. */
		presetKey(name) {
			const slug = String(name).trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9\u4e00-\u9fa5_-]/g, "");
			return slug.length > 0 ? slug.slice(0, 48) : `preset-${Date.now().toString(36)}`;
		}
		/** Names of the servers enabled right now (what a preset would capture). */
		enabledServerNames() {
			return [...this.requireTable().entries()]
				.filter(([, row]) => row.enabled && row.origin !== "cordis")
				.map(([, row]) => row.serverName)
				.sort();
		}
		/**
		* Every saved preset plus the current enabled set, so the page can show
		* which chip is active without a second call.
		*/
		presetsList() {
			const presets = [...(this.presetTable?.entries() ?? [])]
				.map(([id, row]) => ({ id, name: row.name, servers: [...row.servers].sort(), updatedAt: row.updatedAt }))
				.sort((left, right) => left.name.localeCompare(right.name));
			return { ok: true, presets, active: this.enabledServerNames() };
		}
		/**
		* Save (or overwrite) a preset. Omitting `servers` captures the current
		* enabled set — "save what I have now as 写文档".
		* @param request - `{ name, servers? }`.
		*/
		async presetSave(request) {
			const name = String(request?.name ?? "").trim();
			if (name.length === 0) return {
				ok: false,
				error: { code: "MCP_INVALID_SPEC", message: "presetSave requires a name" }
			};
			if (this.presetTable === void 0) return {
				ok: false,
				error: { code: "MCP_PREFS_UNAVAILABLE", message: "toolset presets are unavailable" }
			};
			const servers = Array.isArray(request?.servers) ? request.servers.map((entry) => String(entry)) : this.enabledServerNames();
			const id = this.presetKey(name);
			await this.presetTable.put(id, { name, servers: [...new Set(servers)], updatedAt: Date.now() });
			return { ok: true, ...this.presetsList() };
		}
		/** Delete one preset by id. */
		async presetDelete(request) {
			const id = String(request?.id ?? "");
			if (id === "" || this.presetTable === void 0) return { ok: true, ...this.presetsList() };
			await this.presetTable.delete(id);
			return { ok: true, ...this.presetsList() };
		}
		/**
		* Apply a preset: the listed servers become enabled and every other
		* managed server becomes disabled. Composition-declared rows are left
		* alone (the patch file owns them), and a row whose state already matches
		* costs no remount.
		* @param request - `{ id }` or `{ name }`.
		*/
		async presetApply(request) {
			const table = this.requireTable();
			const wanted = this.presetTable?.get(String(request?.id ?? ""))
				?? [...(this.presetTable?.entries() ?? [])].map(([, row]) => row).find((row) => row.name === request?.name);
			if (wanted === void 0) return {
				ok: false,
				error: { code: "MCP_INVALID_SPEC", message: "no such preset" }
			};
			const names = new Set(wanted.servers);
			const changed = [];
			for (const [id, row] of [...table.entries()]) {
				if (row.origin === "cordis") continue;
				const shouldEnable = names.has(row.serverName);
				if (row.enabled === shouldEnable) continue;
				await table.put(id, { ...row, enabled: shouldEnable });
				changed.push([id, shouldEnable]);
			}
			// Mount/dispose serially: two mounts of one name would collide.
			for (const [id, enabled] of changed) {
				await this.serialize(id, () => enabled ? this.reconcileMount(id) : this.reconcileMount(id));
			}
			return { ok: true, name: wanted.name, servers: wanted.servers, changed: changed.length };
		}
		/**
		* Health snapshot for the rail badge: which enabled servers are not
		* serving tools right now, split into "broken" and "needs authorization"
		* (the second one is actionable, the first one is usually transient).
		*/
		health() {
			const down = [];
			const needsAuth = [];
			let total = 0;
			for (const [id, row] of this.requireTable().entries()) {
				if (!row.enabled || row.origin === "cordis") continue;
				total += 1;
				const mount = this.mounts.get(id);
				if (mount === void 0) continue;
				if (mount.phase !== "failed") continue;
				if (mount.oauthRequired === true) needsAuth.push(row.serverName);
				else down.push(row.serverName);
			}
			return { ok: true, total, down, needsAuth };
		}
		/**
		* One health tick: re-mount enabled servers whose last mount failed for a
		* reason that may have gone away (network blip, a restarted gateway).
		* Servers waiting for authorization are left alone — retrying them only
		* re-opens the browser.
		*/
		healthTick() {
			const now = Date.now();
			this.healthAttempts ??= /* @__PURE__ */ new Map();
			for (const [id, row] of this.requireTable().entries()) {
				if (!row.enabled || row.origin === "cordis") continue;
				const mount = this.mounts.get(id);
				if (mount === void 0 || mount.phase !== "failed") continue;
				if (mount.oauthRequired === true) continue;
				const last = this.healthAttempts.get(id) ?? 0;
				if (now - last < HEALTH_RETRY_MS) continue;
				this.healthAttempts.set(id, now);
				this.ctx.logger.info(`mcp-manager(${id}): health check re-mounts a failed server`);
				this.serialize(id, () => this.reconcileMount(id));
			}
		}
		/** Debounced persist of the usage counters (one write per burst). */
		scheduleStatsFlush() {
			if (this.statsTable === void 0 || this.statsFlushTimer !== void 0) return;
			this.statsFlushTimer = setTimeout(() => {
				this.statsFlushTimer = void 0;
				this.flushToolStats();
			}, 2000);
			this.statsFlushTimer?.unref?.();
		}
		/** Write the counters now; failures cost the counters, never the plugin. */
		flushToolStats() {
			if (this.statsFlushTimer !== void 0) {
				clearTimeout(this.statsFlushTimer);
				this.statsFlushTimer = void 0;
			}
			if (this.statsTable === void 0 || this.stats === void 0) return;
			try {
				const record = this.stats.dehydrate();
				void this.statsTable.put(STATS_KEY, record).catch((error) => {
					this.ctx.logger.warn(`mcp-manager: usage counters not persisted (${errorText(error)})`);
				});
			} catch (error) {
				this.ctx.logger.warn(`mcp-manager: usage counters not persisted (${errorText(error)})`);
			}
		}
		/**
		* Usage statistics for every MCP tool that ran at least once.
		* @param request - `{ top? }`; omitted means every accounted tool.
		* @returns per-tool totals plus the most recent calls.
		*/
		toolStats(request) {
			const top = Number.isFinite(request?.top) && request.top > 0 ? Math.floor(request.top) : void 0;
			const snapshot = this.stats.snapshot({ top, recent: 20 });
			return {
				ok: true,
				...snapshot,
				// Split per server so the page can show a card-level summary
				// without re-deriving the namespace by regex.
				servers: this.statsByServer(snapshot.tools)
			};
		}
		/** Group accounted tools by their `mcp__<server>__<tool>` prefix. */
		statsByServer(tools) {
			const servers = {};
			for (const tool of tools) {
				const rest = tool.name.startsWith("mcp__") ? tool.name.slice(5) : tool.name;
				const separator = rest.indexOf("__");
				const server = separator < 0 ? "" : rest.slice(0, separator);
				const bucket = servers[server] ?? { calls: 0, tools: 0, errors: 0 };
				bucket.calls += tool.calls;
				bucket.errors += tool.errors;
				bucket.tools += 1;
				servers[server] = bucket;
			}
			return servers;
		}
		/** Drop every counter (the page's reset action). */
		toolStatsReset() {
			this.stats.reset();
			this.flushToolStats();
			return { ok: true };
		}
		/** Read the per-tool statistics (page + `/mcp stats`). */
		statsSnapshot(request) {
			return this.toolStats(request);
		}
		/**
		* Sessions that carry their own server scope, for the page's read-only
		* "why is this server missing in that Session" list.
		* @returns one row per scoped Session.
		*/
		sessionScopeList() {
			return {
				ok: true,
				scopes: [...this.sessionScopes.entries()].map(([sessionId, servers]) => ({
					sessionId,
					servers: [...servers].sort(),
					updatedAt: this.scopeTable?.get(sessionId)?.updatedAt ?? 0
				})).sort((left, right) => right.updatedAt - left.updatedAt)
			};
		}
		/**
		* Drop one Session's scope, so it follows the global setting again.
		* @param request - `{ sessionId }`.
		*/
		/**
		* Set one Session's server scope. An empty list clears it (back to the
		* global set); unknown server names are dropped so a rename cannot pin a
		* dead name into storage.
		* @param request - `{ sessionId, servers }`.
		*/
		async sessionScopeSet(request) {
			const sessionId = String(request?.sessionId ?? "");
			if (sessionId === "") return {
				ok: false,
				error: {
					code: "MCP_INVALID_SPEC",
					message: "sessionScopeSet requires a sessionId"
				}
			};
			const known = new Set([...this.requireTable().entries()].map(([, row]) => row.serverName));
			const given = Array.isArray(request?.servers)
				? [...new Set(request.servers.map((entry) => String(entry)).filter((name) => known.has(name)))]
				: void 0;
			// Absent `servers` clears the scope (follow the global set); an empty
			// array is a real scope with nothing in it — "no MCP in this Session".
			if (given === void 0) {
				this.sessionScopes.delete(sessionId);
				await this.persistSessionScope(sessionId, void 0);
			} else {
				this.sessionScopes.set(sessionId, new Set(given));
				await this.persistSessionScope(sessionId, given);
			}
			return { ok: true, ...this.sessionScopeList() };
		}
		async sessionScopeClear(request) {
			const sessionId = String(request?.sessionId ?? "");
			if (sessionId === "") return {
				ok: false,
				error: {
					code: "MCP_INVALID_SPEC",
					message: "sessionScopeClear requires a sessionId"
				}
			};
			this.sessionScopes.delete(sessionId);
			await this.persistSessionScope(sessionId, void 0);
			return { ok: true };
		}
		/**
		* Current UI preferences: where the page is displayed, which tools are
		* pinned, and the per-server search keywords.
		* @returns the whole prefs record (the browser mirrors it into its state).
		*/
		uiPrefs() {
			return { ok: true, ...this.uiPrefsState };
		}
		/**
		* Patch UI preferences. Every field is optional; omitted fields keep their
		* stored value. Writes are durable before the call resolves, and the
		* in-memory mirror (which the admission gate reads per step) is updated
		* only after the row is accepted.
		* @param request - `{ placement?, pins?, aliases? }`.
		* @returns the full accepted prefs, or a business failure.
		*/
		async uiPrefsPatch(request) {
			const next = {
				placement: this.uiPrefsState.placement,
				pins: this.uiPrefsState.pins,
				aliases: this.uiPrefsState.aliases
			};
			if (request?.placement !== void 0) {
				const placement = toUiPlacement(request.placement);
				if (placement === void 0) return {
					ok: false,
					error: {
						code: "MCP_INVALID_SPEC",
						message: "placement must be one of sidebar, settings, both"
					}
				};
				next.placement = placement;
			}
			if (request?.pins !== void 0) {
				if (!Array.isArray(request.pins)) return {
					ok: false,
					error: {
						code: "MCP_INVALID_SPEC",
						message: "pins must be an array of tool names"
					}
				};
				next.pins = [...new Set(request.pins.filter((name) => typeof name === "string" && name.startsWith("mcp__")))];
			}
			if (request?.aliases !== void 0) {
				const aliases = request.aliases;
				if (aliases === null || typeof aliases !== "object" || Array.isArray(aliases)) return {
					ok: false,
					error: {
						code: "MCP_INVALID_SPEC",
						message: "aliases must be a { serverName: string[] } record"
					}
				};
				const cleaned = {};
				for (const [server, words] of Object.entries(aliases)) {
					if (!Array.isArray(words)) return {
						ok: false,
						error: {
							code: "MCP_INVALID_SPEC",
							message: `aliases["${server}"] must be an array of keywords`
						}
					};
					const list = [...new Set(words.filter((word) => typeof word === "string" && word.trim().length > 0).map((word) => word.trim()))];
					if (list.length > 0) cleaned[server] = list;
				}
				next.aliases = cleaned;
			}
			if (this.uiTable === void 0) return {
				ok: false,
				error: {
					code: "MCP_PREFS_UNAVAILABLE",
					message: "the UI preferences storage domain is not available"
				}
			};
			try {
				await this.uiTable.put(UI_PREFS_KEY, next);
			} catch (error) {
				return {
					ok: false,
					error: {
						code: "MCP_PREFS_UNAVAILABLE",
						message: errorText(error)
					}
				};
			}
			this.applyPrefsRow(next);
			return { ok: true, ...this.uiPrefsState };
		}
		/** Server namespace of one `mcp__<server>__<tool>` public name. */
		serverOf(name) {
			const rest = name.slice(5);
			const i = rest.indexOf("__");
			return i < 0 ? rest : rest.slice(0, i);
		}
		/** Every registered MCP tool schema (global view). */
		toolSnapshot() {
			return this.toolDefinitions().filter((tool) => tool.name.startsWith("mcp__"));
		}
		/** Record one tool as hot (most-recently-used), LRU-bounded. */
		touchHot(name) {
			this.hotTools.delete(name);
			this.hotTools.set(name, Date.now());
			while (this.hotTools.size > McpManagerService.HOT_LIMIT) {
				const oldest = this.hotTools.keys().next().value;
				if (oldest === void 0) break;
				this.hotTools.delete(oldest);
			}
		}
		/**
		* Register the `/mcp` human command when the core has a command registry.
		* The page stays the full editor; the command answers the two questions
		* that do not deserve a browser round-trip — "what is connected" and
		* "turn that one off" — plus pinning the tools a Session should not have
		* to search for. Optional dependency: cores without commands simply skip.
		*/
		installCommand() {
			const commands = this.ctx.get("commands");
			if (commands === void 0 || typeof commands.register !== "function") return;
			this.ctx.effect(() => commands.register({
				name: "mcp",
				description: hostText(this.ctx, "commandDesc"),
				input: { hint: hostText(this.ctx, "commandHint") },
				handler: (invocation) => this.runCommand(invocation)
			}), "mcp-manager.command");
		}
		/** One line per managed server: its tool count and live phase. */
		commandStatus() {
			const toolsByServer = /* @__PURE__ */ new Map();
			for (const tool of this.toolSnapshot()) {
				const server = this.serverOf(tool.name);
				toolsByServer.set(server, (toolsByServer.get(server) ?? 0) + 1);
			}
			const rows = [...this.requireTable().entries()].filter(([, row]) => row.origin !== "cordis").sort((left, right) => left[1].serverName.localeCompare(right[1].serverName));
			const lines = rows.map(([id, row]) => {
				const count = toolsByServer.get(row.serverName) ?? 0;
				const phase = row.enabled ? this.mounts.has(id) ? hostText(this.ctx, "commandLive", { count }) : hostText(this.ctx, "commandIdle") : hostText(this.ctx, "commandOff");
				return `- ${row.serverName} · ${phase}`;
			});
			return hostText(this.ctx, "commandStatus", {
				mode: this.toolMode,
				servers: rows.length,
				tools: this.toolSnapshot().length,
				pinned: this.pinned.size,
				lines: lines.join("\n") || hostText(this.ctx, "noServers")
			});
		}
		/**
		* Resolve a pin target: a full `mcp__server__tool` name, or a server name
		* (which pins every tool that server currently exposes, capped so one
		* command cannot blow the resident set up).
		* @param target - tool or server name.
		* @returns matching public tool names.
		*/
		resolvePinTargets(target) {
			if (target.length === 0) return [];
			const pool = this.toolSnapshot().map((tool) => tool.name);
			if (target.startsWith("mcp__")) return pool.includes(target) ? [target] : [];
			return pool.filter((name) => this.serverOf(name) === target).slice(0, 40);
		}
		/**
		* Execute one `/mcp …` invocation.
		* @param invocation - the core's command invocation (carries `rawInput`).
		* @returns a success/error command result with human-readable text.
		*/
		async runCommand(invocation) {
			const raw = String(invocation?.rawInput ?? "").trim();
			const [verb = "status", ...rest] = raw.split(/\s+/);
			const arg = rest.join(" ").trim();
			const text = (value) => ({
				kind: "success",
				text: value
			});
			const usage = () => ({
				kind: "error",
				text: hostText(this.ctx, "commandUsage")
			});
			switch (verb.toLowerCase()) {
				case "status": return text(this.commandStatus());
				case "only": {
					const raw = arg.trim();
					const sessionId = invocation?.agent?.id;
					if (sessionId === void 0) return {
						kind: "error",
						text: hostText(this.ctx, "commandOnlyNoSession")
					};
					if (raw.length === 0) {
						const current = this.sessionScopes.get(sessionId);
						return text(current === void 0
							? hostText(this.ctx, "commandOnlyGlobal")
							: hostText(this.ctx, "commandOnlyCurrent", {
								servers: [...current].sort().join(", ") || hostText(this.ctx, "commandOnlyNone")
							}));
					}
					if (raw.toLowerCase() === "off") {
						this.sessionScopes.delete(sessionId);
						await this.persistSessionScope(sessionId, void 0);
						return text(hostText(this.ctx, "commandOnlyCleared"));
					}
					const known = new Set([...this.requireTable().entries()].map(([, row]) => row.serverName));
					const wanted = raw.split(/[\s,]+/).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
					const unknown = wanted.filter((entry) => !known.has(entry));
					if (unknown.length > 0) return {
						kind: "error",
						text: hostText(this.ctx, "commandOnlyUnknown", {
							servers: unknown.join(", ")
						})
					};
					this.sessionScopes.set(sessionId, new Set(wanted));
					await this.persistSessionScope(sessionId, wanted);
					return text(hostText(this.ctx, "commandOnlySet", {
						servers: wanted.join(", ")
					}));
				}
				case "stats": {
					if (arg.toLowerCase() === "reset") {
						this.toolStatsReset();
						return text(hostText(this.ctx, "commandStatsReset"));
					}
					const report = formatStatsReport(this.stats.snapshot({ top: 10 }), {
						header: hostText(this.ctx, "commandStatsHeader").replace("{limit}", "10"),
						line: hostText(this.ctx, "commandStatsLine"),
						empty: hostText(this.ctx, "commandStatsEmpty"),
						total: ""
					}, { limit: 10 });
					return text(report);
				}
				case "mode": {
					const mode = arg.toLowerCase();
					if (mode !== "search" && mode !== "full") return usage();
					this.toolMode = mode;
					this.hotTools.clear();
					return text(hostText(this.ctx, "commandMode", { mode }));
				}
				case "on":
				case "off": {
					const enabled = verb.toLowerCase() === "on";
					const found = [...this.requireTable().entries()].find(([, row]) => row.serverName === arg && row.origin !== "cordis");
					if (found === void 0) return {
						kind: "error",
						text: hostText(this.ctx, "commandNoServer", { server: arg })
					};
					const [id] = found;
					await this.requireTable().update(id, (current) => ({
						...current,
						enabled
					}));
					await this.serialize(id, () => this.reconcileMount(id));
					return text(hostText(this.ctx, enabled ? "commandOn" : "commandOffDone", { server: arg }));
				}
				case "pin":
				case "unpin": {
					const names = this.resolvePinTargets(arg);
					if (names.length === 0) return {
						kind: "error",
						text: hostText(this.ctx, "commandNoTool", { target: arg })
					};
					const next = new Set(this.pinned);
					for (const name of names) if (verb.toLowerCase() === "pin") next.add(name);
					else next.delete(name);
					const outcome = await this.uiPrefsPatch({ pins: [...next] });
					if (!outcome.ok) return {
						kind: "error",
						text: outcome.error.message
					};
					return text(hostText(this.ctx, verb.toLowerCase() === "pin" ? "commandPinned" : "commandUnpinned", {
						count: names.length,
						total: this.pinned.size
					}));
				}
				default: return usage();
			}
		}
		/**
		* Register the `mcp_tool_search` model tool and the two seams that decide
		* which MCP tools the model sees: a registration-time admission gate for
		* cores that resolve tools per step (DSH ≥ 0.2.2) and the
		* `system-prompt/assemble` transform for cores that still hand the tool
		* list to the waterfall (≤ 0.2.1). Also tracks the hot set on real calls.
		*
		* The gate is installed first, and synchronously: `reconcileDeclared()`
		* mounts servers asynchronously, so wrapping before this point catches
		* every registration a mount will make.
		*/
		installToolControl() {
			// DSH ≥ 0.2.2 builds the model-facing list from a per-step admission
			// set, so filtering inside `system-prompt/assemble` has nothing to
			// filter (the hook never receives `tools`). Declaring `when` at
			// registration time is the seam that still works, and it is what makes
			// `search` mode save tokens again instead of injecting all 300+ tools.
			const admits = (name, context) => {
				// A Session with a scope row sees only the servers it lists. The row
				// is read per step, so `/mcp only` takes effect on the next model step
				// without re-registering anything.
				const sessionId = context?.agent?.id;
				const scope = sessionId === void 0 ? void 0 : this.sessionScopes?.get(sessionId);
				if (scope !== void 0 && !scope.has(this.serverOf(name))) return false;
				return shouldAdmitTool(name, {
					toolMode: this.toolMode,
					toolSwitches: this.toolSwitches,
					hotTools: this.hotTools,
					pinned: this.pinned
				});
			};
			// DSH 0.3.0 dropped `resolve()` and the `when` option, so the
			// registration-time gate cannot exist there; the same decision is
			// installed per Agent instead (see lib/agent-tool-view.js).
			this.disposeAdmissionGate = installAdmissionGate(this.ctx.tools, admits);
			this.admissionGateInstalled = typeof this.disposeAdmissionGate === "function";
			if (!this.admissionGateInstalled && supportsAgentRestriction(this.ctx)) {
				try {
					this.agentToolView = installAgentToolView(this.ctx, { admits, mcpToolNames: () => this.toolSnapshot().map((tool) => tool.name) });
				} catch (error) {
					// A broken per-Agent view must not take the plugin down: the
					// registration-time gate (when present) and the tool search
					// still work, and the diagnosis line reports the failure.
					this.agentViewError = errorText(error);
					this.ctx.logger?.error?.(`mcp-manager: per-Agent tool view unavailable (${this.agentViewError})`);
				}
				this.ctx.effect(() => () => {
					this.agentToolView?.dispose();
					this.agentToolView = undefined;
				}, "mcp-manager.agentToolView");
				this.ctx.logger?.info?.("mcp-manager: per-Agent tool view installed (DSH >= 0.3.0)");
			}
			if (this.admissionGateInstalled) {
				const disposeGate = this.disposeAdmissionGate;
				this.ctx.effect(() => () => {
					this.admissionGateInstalled = false;
					this.disposeAdmissionGate = undefined;
					disposeGate();
				}, "mcp-manager.admissionGate");
				// Tools registered before this point keep their unconditional
				// registration but are filtered per step by the gate's `resolve`
				// wrapper (issue #30), so search mode still applies to them.
				// At boot the count is zero because mounts have not resolved yet.
				const preRegistered = this.toolSnapshot().length;
				if (preRegistered > 0) this.ctx.logger?.info?.(`mcp-manager: ${preRegistered} MCP tool(s) were registered before the admission gate; they are filtered per step through the resolve() wrapper instead of a registration-time when`);
			}
			this.ctx.tools.register({
				name: "mcp_tool_search",
				description: hostText(this.ctx, "toolSearchDesc"),
				parameters: {
					type: "object",
					properties: {
						query: { type: "string", description: hostText(this.ctx, "toolSearchQuery") },
						server: { type: "string", description: hostText(this.ctx, "toolSearchServer") },
						list: { type: "boolean", description: hostText(this.ctx, "toolSearchList") },
						limit: { type: "number", description: hostText(this.ctx, "toolSearchLimit") }
					},
					required: [],
					additionalProperties: false
				},
				output: {
					schema: {
						type: "object",
						properties: { content: { type: "array", items: {} } },
						required: ["content"],
						additionalProperties: false
					},
					render(_args, value) {
						const content = value && Array.isArray(value.content) ? value.content : [];
						return [{ type: "text", text: content.map((block) => block.text ?? "").join("\n") || "(no results)" }];
					}
				},
				execute: async (args) => {
					const query = String(args?.query ?? "").trim();
					const server = typeof args?.server === "string" ? args.server.trim() : "";
					const limit = Math.min(Math.max(Number(args?.limit) || 8, 1), 60);
					const pool = this.toolSnapshot().filter((tool) => this.toolSwitches.get(tool.name) !== false);
					// List mode (and a bare call) answers "what is there" cheaply:
					// name + a one-line description, no parameter schemas.
					if (args?.list === true || query.length === 0) {
						const scoped = server.length === 0 ? pool : pool.filter((tool) => this.serverOf(tool.name) === server);
						const lines = scoped.slice(0, limit).map((tool) => `${tool.name} — ${String(tool.description ?? "").replace(/\s+/g, " ").slice(0, 120)}`);
						return {
							content: [{
								type: "text",
								text: lines.length > 0
									? `${hostText(this.ctx, "searchList", {
										count: scoped.length,
										lines: lines.join("\n")
									})}\n\n${this.registryDiagnosis()}`
									: `${hostText(this.ctx, "searchMiss")}\n\n${this.registryDiagnosis()}`

							}]
						};
					}
					// A hit whose only evidence is prose is a *lead*, not a tool: it
					// must not be made callable, and the answer must say so. Making
					// weak hits hot is what turned "this tool does not exist" into an
					// endless re-search loop (issue #29).
					const { tokens, strong, weak } = rankMatches(pool, query, {
						limit: Math.min(limit, 20),
						server: server.length === 0 ? void 0 : server,
						serverOf: (name) => this.serverOf(name),
						aliasesOf: (serverName) => this.toolAliases.get(serverName) ?? []
					});
					// A model that is sure the tool exists retries the same words; answering
					// a repeated identical search with the same list is what keeps issue
					// #29 spinning. Short-circuit it into a terminal answer instead.
					if (tokens.length > 0 && this.searchGuard.repeat(tokens.join(" "))) {
						return { content: [{ type: "text", text: hostText(this.ctx, "searchRepeat", { query }) }] };
					}
					// Similar-only hits are leads, not results: showing a dozen of them
					// still looks like a jackpot, so cap them hard.
					const picked = strong.length > 0 ? strong : weak.slice(0, 3);
					for (const tool of strong) this.touchHot(tool.name);
					const lines = picked.map((tool) => JSON.stringify({
						name: tool.name,
						description: String(tool.description ?? "").slice(0, 200),
						parameters: tool.parameters
					}));
					// An alias hit says "this server is relevant", not "this tool
					// is the one": with hundreds of tools a whole server can tie at
					// the same score, so tell the model how to enumerate that
					// server instead of leaving it to guess from three names.
					const aliasOnly = [...new Set(picked.filter((tool) => scoreTool(tokens, {
						name: tool.name,
						server: this.serverOf(tool.name),
						description: tool.description
					}) === 0).map((tool) => this.serverOf(tool.name)))];
					// Only a confident hit may claim "hot-enabled". Without one, the
					// answer has to be terminal: name every mounted server, so "no such
					// tool" becomes checkable instead of a thing to search again for.
					const inventory = new Map();
					for (const tool of pool) {
						const name = this.serverOf(tool.name);
						inventory.set(name, (inventory.get(name) ?? 0) + 1);
					}
					const serverNames = [...inventory.keys()].sort();
					const shownServers = serverNames.length > 12
						? `${serverNames.slice(0, 12).join(", ")} …`
						: serverNames.join(", ");
					const body = strong.length > 0
						? hostText(this.ctx, "searchHit", { lines: lines.join("\n") })
						: hostText(this.ctx, "searchNoMatch", {
							servers: shownServers.length > 0 ? shownServers : "-",
							serverCount: serverNames.length,
							leads: lines.length > 0 ? lines.join("\n") : hostText(this.ctx, "searchNoLeads")
						});
					return {
						content: [{
							type: "text",
							text: aliasOnly.length > 0
								? `${body}\n${hostText(this.ctx, "searchAliasHint", { servers: aliasOnly.join(", ") })}`
								: body
						}]
					};
				}
			});
			this.ctx.on("system-prompt/assemble", (assembly, _context, next) => {
				// Cores ≤ 0.2.1 hand the tool list to this waterfall; filter it here.
				// Cores ≥ 0.2.2 attach the list after the waterfall, so `assembly`
				// carries none — the admission gate above is what filters there. Never
				// read `assembly.tools` unconditionally: doing that threw
				// `assembly.tools is not iterable` on every turn and killed the whole
				// pre-step assembly (issue #22).
				const applied = applyToolControl(assembly, {
					toolSwitches: this.toolSwitches,
					toolMode: this.toolMode,
					hotTools: this.hotTools,
					pinned: this.pinned,
					serverOf: (name) => this.serverOf(name),
					promptText: (key, vars) => hostText(this.ctx, key, vars)
				});
				if (!applied) {
					this.assembleSeamBlocked = true;
					if (!this.assembleToolsUnavailableLogged) {
						this.assembleToolsUnavailableLogged = true;
						if (this.admissionGateInstalled) this.ctx.logger?.info?.("mcp-manager: system-prompt/assemble carries no tool list (DSH >= 0.2.2) — per-tool switches and search mode are enforced at registration time through the admission `when` hook");
						else if (this.agentToolView) this.ctx.logger?.info?.("mcp-manager: system-prompt/assemble carries no tool list (DSH >= 0.3) — per-tool switches and search mode are enforced per Agent through tools.restrict()");
						else this.ctx.logger?.warn?.("mcp-manager: system-prompt/assemble carries no tool list and this core exposes no admission hook — per-tool switches and search mode are inactive on this core");
					}
				}
				return next();
			});
			this.ctx.on("tools/result", (exec) => {
				if (exec && typeof exec.name === "string" && exec.name.startsWith("mcp__")) this.touchHot(exec.name);
			});
		}
		/**
		* Read every registered MCP tool with its enable switch and the current
		* injection mode / hot-set size, for the Settings page.
		* @returns the tool-control state.
		*/
		async toolsList() {
			const tools = this.toolSnapshot().map((tool) => ({
				name: tool.name,
				server: this.serverOf(tool.name),
				description: String(tool.description ?? "").slice(0, 140),
				enabled: this.toolSwitches.get(tool.name) !== false
			}));
			return {
				ok: true,
				tools,
				mode: this.toolMode,
				hotSize: this.hotTools.size,
				/**
				* How this core enforces `mode` and the per-tool switches: `admission`
				* (declared at registration, resolved per step — DSH ≥ 0.2.2),
				* `waterfall` (filtered inside `system-prompt/assemble` — ≤ 0.2.1), or
				* `unavailable` (neither seam exists, so the stored config is inert).
				*/
				enforcement: this.admissionGateInstalled ? "admission" : this.assembleSeamBlocked ? "unavailable" : "waterfall"
			};
		}
		/**
		* Set the enable switch of one MCP tool.
		* @param request - Tool name plus the desired enabled state.
		* @returns success or a failure.
		*/
		async toolsSet(request) {
			if (typeof request?.name !== "string" || !request.name.startsWith("mcp__")) {
				return {
					ok: false,
					error: {
						code: "MCP_TOOL_NOT_FOUND",
						message: `invalid MCP tool name "${String(request?.name ?? "")}"`
					}
				};
			}
			this.toolSwitches.set(request.name, request.enabled === true);
			return { ok: true };
		}
		/**
		* Switch the injection mode between `full` (every enabled tool per
		* request) and `search` (resident + hot tools only). Switching clears
		* the hot set.
		* @param request - The mode to apply.
		* @returns the applied mode, or a failure.
		*/
		async toolsMode(request) {
			const mode = request?.mode;
			if (mode !== "full" && mode !== "search") {
				return {
					ok: false,
					error: {
						code: "MCP_TOOL_INVALID_MODE",
						message: "mode must be full|search"
					}
				};
			}
			this.toolMode = mode;
			this.hotTools.clear();
			return { ok: true, mode };
		}
		/**
		* Clear the hot set and the search guard. The cleared tools stay out of
		* the next model request until the model searches for them again; pinned
		* tools live in `this.pinned` and are unaffected.
		* @returns how many tools were cleared and the new hot-set size.
		*/
		async toolsClearHot() {
			const cleared = this.hotTools.size;
			this.hotTools.clear();
			// A cleared hot set must be searchable again: the guard would otherwise
			// answer the same query with "you already asked" for the next 180s.
			this.searchGuard.clear();
			return { ok: true, cleared, hotSize: 0 };
		}
	};
})();
//#endregion
export { Config, McpManagerService, McpManagerService as default };
