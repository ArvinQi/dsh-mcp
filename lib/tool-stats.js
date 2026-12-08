/**
 * Per-tool usage accounting for MCP tools.
 *
 * The question this answers is "which of my 400+ MCP tools are actually being
 * called, and which ones are slow or failing" — something the tool list itself
 * cannot show. It is deliberately tiny and dependency-free:
 *
 * - totals are per public tool name (`mcp__<server>__<tool>`), so a server's
 *   tools can be aggregated by prefix without a second index;
 * - a bounded ring keeps the most recent calls for "what ran just now";
 * - `dehydrate()` / `restore()` are the persistence boundary, so the storage
 *   layer never sees the in-memory shapes.
 *
 * Everything here is synchronous and cheap: `record()` runs on the tool-call
 * path, so it must never throw and never await.
 */

/** Milliseconds since epoch; injectable so tests do not depend on the clock. */
const defaultNow = () => Date.now();

/** Round to one decimal — averages of a 0.5 ms tool look silly as 0.5333… */
function round1(value) {
	return Math.round(value * 10) / 10;
}

/**
 * One tool's running totals.
 * @typedef {{ calls: number, errors: number, totalMs: number, lastMs: number, lastAt: number }} ToolTotal
 */

/**
 * @param {object} [options]
 * @param {() => number} [options.now] clock, injectable for tests
 * @param {number} [options.historyLimit] how many recent calls to keep
 */
export function createToolStats(options = {}) {
	const now = options.now ?? defaultNow;
	const historyLimit = Math.max(0, options.historyLimit ?? 300);
	/** @type {Map<string, ToolTotal>} */
	const totals = new Map();
	/** @type {Array<{ name: string, ok: boolean, ms: number, at: number }>} */
	const history = [];

	/** @returns {ToolTotal} */
	function bucket(name) {
		let entry = totals.get(name);
		if (entry === undefined) {
			entry = { calls: 0, errors: 0, totalMs: 0, lastMs: 0, lastAt: 0 };
			totals.set(name, entry);
		}
		return entry;
	}

	return {
		/**
		 * Account for one finished call. Never throws: a stats bug must not turn
		 * a successful tool call into a failed one.
		 * @param {string} name public tool name
		 * @param {{ ms?: number, ok?: boolean }} [timing]
		 */
		record(name, timing = {}) {
			try {
				if (typeof name !== "string" || name === "") return;
				const ms = Number.isFinite(timing.ms) ? Math.max(0, timing.ms) : 0;
				const ok = timing.ok !== false;
				const at = now();
				const entry = bucket(name);
				entry.calls += 1;
				if (!ok) entry.errors += 1;
				entry.totalMs += ms;
				entry.lastMs = ms;
				entry.lastAt = at;
				if (historyLimit > 0) {
					history.push({ name, ok, ms, at });
					if (history.length > historyLimit) history.splice(0, history.length - historyLimit);
				}
			} catch {
				// Accounting is best-effort by design.
			}
		},

		/**
		 * Aggregate view for the page and the `/mcp stats` command.
		 * @param {{ top?: number, recent?: number, filter?: (name: string) => boolean }} [options]
		 */
		snapshot(options = {}) {
			const filter = options.filter ?? (() => true);
			const tools = [...totals.entries()]
				.filter(([name]) => filter(name))
				.map(([name, entry]) => ({
					name,
					calls: entry.calls,
					errors: entry.errors,
					failureRate: entry.calls === 0 ? 0 : round1((entry.errors / entry.calls) * 100),
					avgMs: entry.calls === 0 ? 0 : round1(entry.totalMs / entry.calls),
					lastMs: entry.lastMs,
					lastAt: entry.lastAt
				}))
				.sort((left, right) => right.calls - left.calls || right.lastAt - left.lastAt);
			const top = Math.max(0, options.top ?? tools.length);
			const recentLimit = Math.max(0, options.recent ?? 0);
			return {
				tools: tools.slice(0, top),
				totalCalls: tools.reduce((sum, tool) => sum + tool.calls, 0),
				toolCount: tools.length,
				recent: recentLimit === 0 ? [] : history.slice(-recentLimit).reverse()
			};
		},

		/** Persistable form: plain JSON, one row per tool. */
		dehydrate() {
			const tools = {};
			for (const [name, entry] of totals) {
				tools[name] = {
					calls: entry.calls,
					errors: entry.errors,
					totalMs: entry.totalMs,
					lastMs: entry.lastMs,
					lastAt: entry.lastAt
				};
			}
			return { version: 1, tools };
		},

		/**
		 * Load persisted totals. Malformed input is skipped per entry rather than
		 * rejected wholesale: a hand-edited row must not lose the whole history.
		 * @param {unknown} stored
		 * @returns {number} how many tool entries were accepted
		 */
		restore(stored) {
			let accepted = 0;
			try {
				const tools = stored !== null && typeof stored === "object" ? stored.tools : undefined;
				if (tools === null || typeof tools !== "object") return 0;
				for (const [name, raw] of Object.entries(tools)) {
					if (typeof name !== "string" || name === "" || raw === null || typeof raw !== "object") continue;
					const num = (value) => (Number.isFinite(value) && value >= 0 ? value : 0);
					totals.set(name, {
						calls: num(raw.calls),
						errors: num(raw.errors),
						totalMs: num(raw.totalMs),
						lastMs: num(raw.lastMs),
						lastAt: num(raw.lastAt)
					});
					accepted += 1;
				}
			} catch {
				// Ignore a corrupt row entirely.
			}
			return accepted;
		},

		/** Drop every counter (the page's "reset" action). */
		reset() {
			totals.clear();
			history.length = 0;
		},

		/** Number of accounted tools (tests and diagnostics). */
		get size() {
			return totals.size;
		}
	};
}

/**
 * Render a snapshot as the `/mcp stats` report. Kept pure (labels in, text out)
 * so the wording is testable without a Host context.
 *
 * @param {ReturnType<typeof createToolStats>['snapshot']} snapshot
 * @param {{ header: string, line: string, empty: string, total: string }} labels
 *   `{header}`/`{total}`/`{count}`/`{name}`/`{calls}`/`{avg}`/`{errors}`/`{rate}` placeholders.
 * @param {{ limit?: number }} [options]
 */
export function formatStatsReport(snapshot, labels, options = {}) {
	const limit = Math.max(1, options.limit ?? 10);
	const fill = (template, values) => String(template).replace(/\{(\w+)\}/g, (match, key) => (
		key in values ? String(values[key]) : match
	));
	const rows = (snapshot.tools ?? []).slice(0, limit).map((tool) => {
		const shortName = tool.name.startsWith("mcp__") ? tool.name.slice(5).replace("__", " · ") : tool.name;
		return fill(labels.line, {
			name: shortName,
			calls: tool.calls,
			avg: tool.avgMs,
			errors: tool.errors,
			rate: tool.failureRate
		});
	});
	const head = fill(labels.header, {
		count: snapshot.toolCount ?? 0,
		total: snapshot.totalCalls ?? 0
	});
	const body = rows.length > 0 ? rows.join("\n") : labels.empty;
	return `${head}\n${body}`;
}
