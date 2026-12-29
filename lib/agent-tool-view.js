/**
 * Per-Agent tool visibility for DSH ≥ 0.3.0.
 *
 * Why this module exists
 * ----------------------
 * 0.2.2 filtered MCP tools at registration time: `register(definition, { when })`
 * stored a condition the core evaluated once per step (`tools.resolve()`).
 * 0.3.0 removed both `resolve()` and the `when` option; registrations are
 * unconditional and the model-facing list is built from the root the scope
 * selects. The seam that survives is `tools.restrict({ allow, deny })`: called
 * from an **Agent-scoped context**, it masks that Agent's inherited tools.
 *
 * So this module mirrors the old `when` semantics with restrictions:
 *
 * - one scope per Agent (`createScope(ctx, agent)` from `@deepseek-ai/dsh-scope`),
 * - the restriction is recomputed on `agent/created`, on `agent/pre-step`, and
 *   after every session event, so `/mcp only`, pins, mode switches, per-tool
 *   switches and a fresh `mcp_tool_search` hit all take effect on the next
 *   model step — exactly as before,
 * - the restriction names ONLY MCP tools and expresses them as a **deny** list:
 *   an allow whitelist has to enumerate every inherited tool, and on 0.3.0-rc.2
 *   an Agent-scoped `tools.names().restrictable` omits the whole preset layer
 *   (bash/read/write/web_*), so an allow list masked core tools (issue #35).
 *   A deny list can never lose a tool it does not name.
 *
 * Timing is the subtle part: a step's tool list is captured *before* the
 * `agent/pre-step` waterfall, so a hook there alone applies one step late. The
 * session-event refresh is what puts a newly hot tool into the very next step.
 *
 * Compatibility: `@deepseek-ai/dsh-scope` only exists on 0.3.0+, so the scope
 * factory is imported lazily; when it is unavailable this module no-ops and the
 * registration-time gate keeps working.
 * @module dsh-mcp/agent-tool-view
 */

/** Marker so a reload cannot stack a second view manager. */
const VIEW_MARK = Symbol.for("dsh-mcp.agent-tool-view");

/** Prefix every MCP tool carries. */
const MCP_PREFIX = "mcp__";

/**
 * Read the `tools` service off a scoped context on Cordis ≥ 4 (`@deepseek-ai/cordis`).
 *
 * `createScope(ctx, key)` mints a bare child plugin whose fiber declares no
 * `inject`. On DSH 0.4 (Cordis 4.3) reading `scopeCtx.tools` through the
 * property proxy therefore throws `cannot get property "tools" without inject`.
 * `scopeCtx.get("tools")` reads the service store directly and returns the
 * service proxy still bound to `scopeCtx`, so `restrict()` sees the Agent scope.
 * Falls back to `scopeCtx.tools` for plain-object test doubles without `get`.
 *
 * @param {any} scopeCtx - the Agent-scoped context.
 * @returns {any} the `tools` service as seen from `scopeCtx`.
 */
function toolsOf(scopeCtx) {
	if (typeof scopeCtx?.get === "function") {
		const viaGet = scopeCtx.get("tools");
		if (viaGet !== void 0) return viaGet;
	}
	return scopeCtx?.tools;
}

/**
 * Whether two allow lists name the same tools in the same order.
 * @param {string[] | undefined} a - the list currently in force.
 * @param {string[] | undefined} b - the list just computed.
 * @returns {boolean} true when re-installing would change nothing.
 */
function sameNames(a, b) {
	if (a === void 0 || b === void 0) return false;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
	return true;
}

/**
 * Whether this core offers the Agent-scoped restriction seam.
 * @param {any} ctx - the plugin context.
 * @returns {boolean} true when `restrict()` and `createScope` are usable.
 */
export function supportsAgentRestriction(ctx) {
	const tools = ctx?.tools;
	return typeof tools?.restrict === "function" && tools.restrict[VIEW_MARK] !== true && typeof tools?.names === "function";
}

/**
 * Install the per-Agent restriction manager.
 *
 * @param {any} ctx - the plugin context (it owns the scopes and their lifetimes).
 * @param {object} options
 * @param {(name: string, agent: any) => boolean} options.admits - the admission decision for one MCP tool and the Agent asking.
 * @param {() => string[]} [options.mcpToolNames] - every registered MCP tool name (the manager's tool snapshot); merged with `tools.names().restrictable` so the deny list cannot miss a name the scope does not report.
 * @param {import("@deepseek-ai/dsh-scope").ScopeFactory} [options.createScope] - scope factory (injected for tests).
 * @returns {{ dispose: () => void, stats: () => object }} the disposer the caller owns and the
 *   live counters the plugin's diagnosis line reads.
 */
export function installAgentToolView(ctx, options) {
	const { admits } = options;
	if (typeof ctx?.tools?.restrict !== "function") return { dispose: () => {}, stats: () => ({ agents: 0, allowed: 0, ready: false }) };

	/** Agent → its scope and the restriction currently installed in it. */
	const views = new Map();
	/** Agents seen before the scope factory resolved, re-synced once it does. */
	const pending = new Set();
	let disposed = false;
	/** Last failure, surfaced through `stats()` so a broken view is diagnosable. */
	let lastError;
	/** Resolved `createScope`, or null when this core has no scope package. */
	let createScope = typeof options.createScope === "function" ? options.createScope : null;
	if (createScope === null) {
		void import("@deepseek-ai/dsh-scope").then(
			(module) => {
				createScope = typeof module.createScope === "function" ? module.createScope : null;
				for (const agent of pending) sync(agent);
				pending.clear();
			},
			() => { /* 0.2.x: the registration-time gate owns admission */ },
		);
	}

	/**
	 * Compute the MCP-tool deny list one Agent needs right now.
	 * @param {any} scopeCtx - the Agent-scoped context.
	 * @param {any} agent - the Agent the scope belongs to.
	 * @returns {string[] | undefined} the deny list, or undefined when nothing must change.
	 */
	const denyList = (scopeCtx, agent) => {
		const tools = toolsOf(scopeCtx);
		// Names the registry says it can restrict (MCP ones among them) plus every
		// MCP tool the manager knows about: `restrictable` is not guaranteed to
		// list everything an Agent can see (issue #35).
		const mcpNames = new Set();
		const known = tools.names?.()?.restrictable;
		if (known !== undefined) {
			for (const name of known) if (typeof name === "string" && name.startsWith(MCP_PREFIX)) mcpNames.add(name);
		}
		let registered = [];
		try { registered = options.mcpToolNames?.() ?? []; } catch { registered = []; }
		for (const name of registered) if (typeof name === "string" && name.startsWith(MCP_PREFIX)) mcpNames.add(name);
		if (known === undefined && mcpNames.size === 0) return void 0;
		const deny = [];
		for (const name of mcpNames) {
			// `admits` reads `context.agent.id` for the Session scope row, so hand it
			// the shape a tool execution would: without the wrapper `/mcp only` has no
			// effect on 0.3.0 (an Agent.id is already the SessionId).
			if (!admits(name, { agent })) deny.push(name);
		}
		return deny.sort();
	};

	/** Recompute one Agent's restriction; failures are logged, never thrown at the loop. */
	const sync = (agent) => {
		if (disposed || agent === void 0) return;
		if (createScope === null) {
			pending.add(agent);
			return;
		}
		try {
			let view = views.get(agent);
			if (view === void 0) {
				const scope = createScope(ctx, agent);
				view = { scope, restriction: void 0 };
				views.set(agent, view);
			}
			const deny = denyList(view.scope.ctx, agent);
			if (deny === void 0) return;
			// A refresh runs after every session event, so the usual outcome is
			// "nothing changed": re-installing there would churn the registry (and
			// the model cache) for nothing.
			if (view.restriction !== void 0 && sameNames(view.deny, deny)) return;
			// Restrictions intersect, so the previous one must be lifted first:
			// otherwise a widening change could never take effect.
			// A failed re-install must not leave a stale entry counted as restricted.
			view.restriction?.();
			view.restriction = void 0;
			view.restriction = toolsOf(view.scope.ctx).restrict({ deny });
			view.deny = deny;
		} catch (error) {
			lastError = String(error);
			ctx.logger?.warn?.(`mcp-manager: per-Agent tool view not applied (${lastError})`);
		}
	};

	/**
	 * Recompute every tracked Agent now.
	 *
	 * A step's tool list is captured **before** the `agent/pre-step` waterfall
	 * (dsh-agent-loop: `ToolStep.capture()` → `systemPrompt.assemble()` →
	 * `agent/pre-step`), so refreshing only in that waterfall admits a tool one
	 * step late — a search in step N first became callable in step N+2. Session
	 * events publish synchronously on append, and a step always appends its
	 * `tool/result` before the next step captures a list, so refreshing here is
	 * what restores the 0.2.x behaviour: search once, call it on the next step.
	 */
	const refresh = () => {
		for (const agent of [...views.keys()]) sync(agent);
		for (const agent of [...pending]) sync(agent);
	};

	const stopCreated = ctx.on("agent/created", ({ agent }) => sync(agent));
	// `agent/pre-step` is a waterfall: its decision is whatever the chain returns,
	// and a listener that never calls `next()` vetoes the rest of the chain —
	// including the loop's own `{ kind: "enter" }`. Returning nothing there made
	// the turn fail on `decision.kind`. Refresh the view, then continue.
	const stopPreStep = ctx.on("agent/pre-step", ({ agent }, next) => {
		sync(agent);
		return next();
	});
	// See `refresh()`: the admission has to be in force before the next capture.
	const stopSessionEvent = ctx.on("session/event", () => refresh());
	const stopDisposed = ctx.on("agent/disposed", ({ agent }) => {
		const view = views.get(agent);
		views.delete(agent);
		try {
			view?.restriction?.();
			void Promise.resolve(view?.scope.dispose()).catch(() => {});
		} catch {
			// A disposing Agent must never surface an error from cleanup.
		}
	});

	const dispose = () => {
		disposed = true;
		stopCreated?.();
		stopPreStep?.();
		stopSessionEvent?.();
		stopDisposed?.();
		for (const view of views.values()) {
			try {
				view.restriction?.();
				void Promise.resolve(view.scope.dispose()).catch(() => {});
			} catch {
				// ignore
			}
		}
		views.clear();
		pending.clear();
	};

	return {
		dispose,
		refresh,
		/** Live counters for the plugin's own diagnosis line. */
		stats: () => ({ agents: views.size, allowed: [...views.values()].filter((view) => view.restriction !== void 0).length, ready: createScope !== null, ...lastError === void 0 ? {} : { lastError } })
	};
}
