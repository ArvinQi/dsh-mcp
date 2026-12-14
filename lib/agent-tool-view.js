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
 * - the restriction is recomputed on `agent/created` and again on
 *   `agent/pre-step`, so `/mcp only`, pins, mode switches and per-tool switches
 *   all take effect on the next model step — exactly as before,
 * - `allow` must enumerate every inherited tool (a whitelist), so non-MCP tools
 *   are always kept; only the MCP names are filtered through the predicate.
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
	 * Compute the inherited-tool whitelist one Agent needs right now.
	 * @param {any} scopeCtx - the Agent-scoped context.
	 * @param {any} agent - the Agent the scope belongs to.
	 * @returns {string[] | undefined} the allow list, or undefined when nothing must change.
	 */
	const allowList = (scopeCtx, agent) => {
		const tools = scopeCtx.tools;
		// `restrictable` is the set an `allow` filter may name.
		const known = tools.names()?.restrictable;
		if (known === undefined) return void 0;
		const allow = [];
		for (const name of known) {
			if (!name.startsWith(MCP_PREFIX)) {
				allow.push(name);
				continue;
			}
			if (admits(name, agent)) allow.push(name);
		}
		return allow;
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
			const allow = allowList(view.scope.ctx, agent);
			if (allow === void 0) return;
			// Restrictions intersect, so the previous one must be lifted first:
			// otherwise a widening change could never take effect.
			// A failed re-install must not leave a stale entry counted as restricted.
			view.restriction?.();
			view.restriction = void 0;
			view.restriction = view.scope.ctx.tools.restrict({ allow });
		} catch (error) {
			lastError = String(error);
			ctx.logger?.warn?.(`mcp-manager: per-Agent tool view not applied (${lastError})`);
		}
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
		/** Live counters for the plugin's own diagnosis line. */
		stats: () => ({ agents: views.size, allowed: [...views.values()].filter((view) => view.restriction !== void 0).length, ready: createScope !== null, ...lastError === void 0 ? {} : { lastError } })
	};
}
