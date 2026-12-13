/**
 * Registration-time admission gate: search mode and per-tool switches on the
 * DSH cores that filter tools *before* the system prompt is built.
 *
 * Why this exists
 * ---------------
 * DSH ≤ 0.2.1 handed `system-prompt/assemble` an assembly with `tools` already
 * attached, so `lib/tool-assembly.js` could filter that list in the waterfall.
 *
 * DSH ≥ 0.2.2 does not: `@deepseek-ai/dsh-tools` publishes the model-facing
 * tool list through a `systemPrompt.tools()` contributor built from a
 * **per-step admission set** (`tools.resolve()` → `registration.when(context)`),
 * and the waterfall runs without a tool list. Filtering an already-built list
 * therefore cannot work — a tool outside the admission set never reaches the
 * prompt, and a tool inside it cannot be removed afterwards.
 *
 * The only seam that still carries a decision is the registration itself:
 * `register(definition, { when })` stores a condition that `resolve()` evaluates
 * once per step. So the plugin declares `when` at registration time and lets the
 * core do the admission — which is also cheaper, because the model never sees
 * the tool it was not admitted for.
 *
 * Bare core compatibility: `register` on ≤ 0.2.1 takes a single argument and
 * ignores the extra one, so the waterfall transform in `tool-assembly.js` keeps
 * working there untouched. This gate is installed only when the core actually
 * exposes the admission seam (`tools.resolve`).
 * @module dsh-mcp/tool-admission
 */

/** Marks one wrapper as this plugin's gate, so a reload cannot stack a second. */
const GATE_MARK = Symbol.for("dsh-mcp.admission-gate");

/**
 * Whether one MCP tool may enter a step's model-facing tool set.
 *
 * - a switched-off tool is never admitted;
 * - `search` mode admits the hot set (recently searched or called), whatever
 *   `mcp_tool_search` injected for the next step, and every **pinned** tool
 *   (an operator's "always visible" list, so a frequent tool needs no search
 *   round-trip in a fresh Session);
 * - `full` mode admits every tool that is not switched off.
 *
 * The hot set is read live: `when` is evaluated per step, so a tool that
 * `mcp_tool_search` just recorded becomes admissible on the very next step.
 * @param {string} name - public tool name (`mcp__<server>__<tool>`).
 * @param {object} state - live plugin state.
 * @param {string} state.toolMode - `search` or `full`.
 * @param {Map<string, boolean>} state.toolSwitches - public name → enabled.
 * @param {Map<string, number>} state.hotTools - the resident/hot tool names.
 * @param {Set<string>} [state.pinned] - tools the operator pinned as resident.
 * @returns {boolean} whether the tool may be shown to the model this step.
 */
export function shouldAdmitTool(name, state) {
	const { toolMode, toolSwitches, hotTools, pinned } = state;
	if (toolSwitches.get(name) === false) return false;
	if (toolMode === "search") return hotTools.has(name) || (pinned !== undefined && pinned.has(name));
	return true;
}

/**
 * Install the admission gate on a tool registry, or report that this core does
 * not need it.
 *
 * Every `mcp__*` registration is wrapped so the core receives a `when`
 * condition built from `isAdmitted`. A caller-supplied `when` is preserved and
 * still wins: the plugin's admission is ANDed after it, never in front of it.
 * Registrations outside the `mcp__` namespace — notably `mcp_tool_search`
 * itself, which must stay callable to admit anything at all — pass through
 * untouched.
 *
 * @param {object} tools - the core's `tools` service (`ctx.tools`).
 * @param {(name: string, context?: { agent?: { id?: string } }) => boolean} isAdmitted
 *   live admission decision; the step's activation context is passed through so
 *   a decision can be per-Session.
 * @returns {(() => void) | undefined} a disposer restoring the original
 *   `register`, or `undefined` when this core has no admission seam (in which
 *   case the waterfall transform remains the only filter and nothing is
 *   monkey-patched).
 */
export function installAdmissionGate(tools, isAdmitted) {
	if (tools === null || typeof tools !== "object") return undefined;
	if (typeof tools.register !== "function") return undefined;
	// `tools.resolve()` is the per-step admission pass introduced with the
	// `when` option; without it the extra argument would be dead weight and the
	// waterfall transform is still the working path.
	if (typeof tools.resolve !== "function") return undefined;
	if (tools.register[GATE_MARK] === true) return () => {};

	const original = tools.register;
	const hadOwnRegister = Object.prototype.hasOwnProperty.call(tools, "register");

	// Tools that already existed when this gate was installed carry no `when`
	// and would therefore ignore search mode forever (issue #30: enabling the
	// plugin in a running core leaves earlier registrations unconditional).
	// Their definitions must stay registered — the search still has to find
	// them — so they are filtered per step instead, on the way out of
	// `resolve()`.
	let preRegistered = new Set();
	try {
		// 0.2.x lists registrations with `schemas()`; 0.3.0 replaced it with
		// `getAll()`, whose entries are the definitions.
		const existing = typeof tools.getAll === "function"
			? (() => { try { return tools.getAll(); } catch { return undefined; } })()
			: typeof tools.schemas === "function" ? tools.schemas() : undefined;
		if (Array.isArray(existing)) {
			preRegistered = new Set(existing
				.map((tool) => (tool !== null && typeof tool === "object" && typeof tool.name === "string" ? tool.name : undefined))
				.filter((name) => name !== undefined && name.startsWith("mcp__")));
		}
	} catch {
		preRegistered = new Set();
	}

	const gate = function registerWithAdmission(definition, options) {
		const name = definition !== null && typeof definition === "object" && typeof definition.name === "string"
			? definition.name
			: undefined;
		if (name === undefined || !name.startsWith("mcp__")) {
			return original.call(this, definition, options);
		}
		const base = options !== null && typeof options === "object" ? options : {};
		const callerWhen = base.when;
		const when = typeof callerWhen === "function"
			? async (context) => (await callerWhen(context)) && isAdmitted(name, context)
			: (context) => isAdmitted(name, context);
		return original.call(this, definition, { ...base, when });
	};
	gate[GATE_MARK] = true;
	tools.register = gate;

	// `resolve()` returns `{ dispose, view(scope) }`; the model-facing list is
	// whatever `view()` yields, so filtering there keeps the registered
	// definition intact while still hiding a pre-gate tool for the step.
	const originalResolve = tools.resolve;
	const hadOwnResolve = Object.prototype.hasOwnProperty.call(tools, "resolve");
	const resolveGate = async function resolveWithAdmission(context) {
		const selection = await originalResolve.call(this, context);
		if (preRegistered.size === 0 || selection === null || typeof selection !== "object" || typeof selection.view !== "function") {
			return selection;
		}
		return Object.freeze({
			dispose: () => selection.dispose(),
			view: (scope) => {
				const visible = selection.view(scope);
				if (!(visible instanceof Map) || visible.size === 0) return visible;
				const filtered = new Map();
				for (const [name, definition] of visible) {
					// The step context must reach the decision here too: a pre-gate
					// tool is still subject to a Session scope, and dropping the
					// context would silently treat every Session as unscoped.
					if (preRegistered.has(name) && !isAdmitted(name, context)) continue;
					filtered.set(name, definition);
				}
				return filtered;
			}
		});
	};
	tools.resolve = resolveGate;

	return () => {
		// Only undo our own patches: a later plugin may have wrapped either
		// seam in turn, and deleting their wrapper would re-open the hole.
		if (tools.register === gate) {
			if (hadOwnRegister) tools.register = original;
			else delete tools.register;
		}
		if (tools.resolve === resolveGate) {
			if (hadOwnResolve) tools.resolve = originalResolve;
			else delete tools.resolve;
		}
	};
}
