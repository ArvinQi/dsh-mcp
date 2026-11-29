/**
 * Keyword matching for `mcp_tool_search`, kept dependency-free on purpose:
 * `lib/index.js` imports `@deepseek-ai/*` and therefore cannot be unit-tested
 * outside a DSH installation, while the matching rules are exactly what needs
 * tests (Chinese queries, server scoping, alias keywords).
 *
 * Why not the obvious `split(/\W+/)`: a Chinese query has no spaces, so
 * `提交代码` used to become one token that could only match a literal
 * substring of an English tool description — i.e. never. CJK runs are
 * expanded into overlapping bigrams instead, which degrades gracefully for
 * Chinese descriptions and still works for a phrase like `飞书 文档`.
 * @module dsh-mcp/tool-search
 */

/**
 * Split a query into matchable tokens.
 *
 * Latin/digit runs stay whole. A CJK run is kept whole *and* expanded into
 * overlapping bigrams, so `提交代码` matches `提交` and `代码` independently.
 *
 * @param {string} query - the model's raw query.
 * @returns {string[]} distinct, lowercased tokens (empty for a blank query).
 */
export function tokenizeQuery(query) {
	const text = String(query ?? "").toLowerCase();
	if (text.trim().length === 0) return [];
	const seen = new Set();
	const tokens = [];
	// `mcp` is the namespace prefix of *every* public tool name, so counting it
	// as a matched token lets a three-word query look 2/3 covered while the one
	// word that actually identifies the tool ("ssh") is missing — exactly the
	// false positive of issue #29. It carries no information; drop it.
	const noise = new Set(["mcp"]);
	const push = (token) => {
		if (token.length === 0 || noise.has(token) || seen.has(token)) return;
		seen.add(token);
		tokens.push(token);
	};
	for (const run of text.split(/[^a-z0-9\u3040-\u30ff\u4e00-\u9fff]+/)) {
		if (run.length === 0) continue;
		if (!/[\u3040-\u30ff\u4e00-\u9fff]/.test(run)) {
			push(run);
			continue;
		}
		push(run);
		for (let index = 0; index + 1 < run.length; index += 1) push(run.slice(index, index + 2));
	}
	return tokens;
}

/**
 * Score one tool against the tokens, and say whether the hit is *confident*.
 *
 * Precedence mirrors how a person would judge a hit: the server name answers
 * "which system", the tool name answers "which action", the description and
 * the operator's own aliases answer everything else.
 *
 * `strong` is the difference between "this is the tool you asked for" and
 * "this tool's prose happens to contain one of your words". It is decided by
 * **coverage**, not by any single token: almost every MCP tool contains
 * `list`/`get`/`search` somewhere, so "any token matched" is always true and
 * useless (issue #29). A hit is confident when it matched (essentially) the
 * whole query — every token for short queries, all but one for long ones.
 *
 * @param {string[]} tokens - output of {@link tokenizeQuery}.
 * @param {{ name: string, server?: string, description?: string, aliases?: readonly string[] }} entry - one tool.
 * @returns {{ score: number, matched: number, strong: boolean }} `score` is 0
 *   when nothing matched, `matched` counts distinct tokens that hit anywhere,
 *   and `strong` says the match covers the query.
 */
export function matchTool(tokens, entry) {
	const name = String(entry?.name ?? "").toLowerCase();
	const server = String(entry?.server ?? "").toLowerCase();
	const description = String(entry?.description ?? "").toLowerCase();
	const aliases = (entry?.aliases ?? []).join(" ").toLowerCase();
	let score = 0;
	const matchedTokens = new Set();
	// An alias hit is operator-curated ("提交" → the GitLab server), so it is
	// evidence of identity rather than a lucky word match.
	let aliasHit = false;
	for (const token of tokens) {
		if (server.length > 0 && server.includes(token)) {
			score += 2;
			matchedTokens.add(token);
		} else if (name.includes(token)) {
			score += 3;
			matchedTokens.add(token);
		} else if (description.includes(token)) {
			score += 1;
			matchedTokens.add(token);
		} else if (aliases.includes(token)) {
			score += 1;
			matchedTokens.add(token);
			aliasHit = true;
		}
	}
	const matched = matchedTokens.size;
	// Two-thirds of the query must be covered: enough to reject "one generic
	// word matched" (`ssh list servers` vs a tool that only has `list`), loose
	// enough that a CJK phrase and its bigrams still count as one hit.
	const needed = Math.max(1, Math.ceil((tokens.length * 2) / 3));
	return { score, matched, strong: tokens.length > 0 && (aliasHit || matched >= needed) };
}

/**
 * Score one tool against the tokens (number-only shorthand for
 * {@link matchTool}).
 *
 * @param {string[]} tokens - output of {@link tokenizeQuery}.
 * @param {{ name: string, server?: string, description?: string, aliases?: readonly string[] }} entry - one tool.
 * @returns {number} 0 when nothing matched; higher is better.
 */
export function scoreTool(tokens, entry) {
	return matchTool(tokens, entry).score;
}

/**
 * Rank a pool of tools and split the hits into confident matches and weak ones.
 *
 * Ties keep pool order, so a canonical registration order produces a stable
 * result (prompt-cache friendly and reproducible in tests).
 *
 * @param {readonly object[]} pool - tools with `name` plus optional description.
 * @param {string} query - raw model query.
 * @param {{ limit?: number, server?: string, serverOf?: (name: string) => string, aliasesOf?: (server: string) => readonly string[] }} [options] -
 *   `server` restricts the pool before scoring; `serverOf`/`aliasesOf`
 *   project those fields for scoring.
 * @returns {{ tokens: string[], strong: object[], weak: object[] }} `strong`
 *   holds name/server hits, `weak` holds description/alias-only hits; each is
 *   already sorted best-first and capped at `limit`. A blank query returns
 *   the pool head as `strong` with an empty token list.
 */
export function rankMatches(pool, query, options = {}) {
	const { limit = 8, server, serverOf, aliasesOf } = options;
	const tokens = tokenizeQuery(query);
	const scoped = server === undefined || server.length === 0
		? pool
		: pool.filter((tool) => (serverOf ? serverOf(tool.name) : String(tool.server ?? "")) === server);
	if (tokens.length === 0) return { tokens, strong: scoped.slice(0, limit), weak: [] };
	const strong = [];
	const weak = [];
	for (const tool of scoped) {
		const serverName = serverOf ? serverOf(tool.name) : String(tool.server ?? "");
		const { score, strong: confident } = matchTool(tokens, {
			name: tool.name,
			server: serverName,
			description: tool.description,
			aliases: aliasesOf ? aliasesOf(serverName) : undefined
		});
		if (score <= 0) continue;
		(confident ? strong : weak).push({ tool, score });
	}
	const best = (entries) => entries.sort((left, right) => right.score - left.score).slice(0, limit).map((entry) => entry.tool);
	return { tokens, strong: best(strong), weak: best(weak) };
}

/**
 * Rank a pool of tools, dropping non-matches and returning the best `limit`.
 *
 * Confident hits win outright; weak ones are only offered when nothing matched
 * by name, so an unrelated query degrades to "similar tools" instead of
 * pretending to have found the tool.
 *
 * @param {readonly object[]} pool - tools with `name` plus optional description.
 * @param {string} query - raw model query.
 * @param {{ limit?: number, server?: string, serverOf?: (name: string) => string, aliasesOf?: (server: string) => readonly string[] }} [options] - see {@link rankMatches}.
 * @returns {object[]} ranked tools.
 */
export function rankTools(pool, query, options = {}) {
	const { strong, weak } = rankMatches(pool, query, options);
	return strong.length > 0 ? strong : weak;
}

/**
 * Short-lived guard against the same query being searched over and over.
 *
 * Issue #29's loop survived a better answer because a model that is sure a
 * tool exists will simply try again with the same words. The guard makes the
 * second identical search return a different, terminal answer ("you already
 * asked; the result will not change") instead of the same list again, so the
 * loop has somewhere to stop even when the model's plan does not.
 *
 * State is host-wide and time-bounded on purpose: the tool has no per-session
 * context to key on, and a loop happens within seconds. A legitimate repeat
 * after `ttlMs` is answered normally again.
 */
export function createQueryGuard(options = {}) {
	const ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : 180_000;
	const limit = Number(options.limit) > 0 ? Number(options.limit) : 64;
	const seen = new Map();
	/**
	 * Record `key` and report whether it was already answered recently.
	 * @param {string} key - normalized query (`tokens.join(" ")`).
	 * @param {number} [now] - injectable clock for tests.
	 * @returns {boolean} true when the same key was seen within `ttlMs`.
	 */
	const repeat = (key, now = Date.now()) => {
		if (key.length === 0) return false;
		for (const [existing, at] of seen) {
			if (now - at > ttlMs) seen.delete(existing);
		}
		const previous = seen.get(key);
		seen.set(key, now);
		while (seen.size > limit) {
			const oldest = seen.keys().next().value;
			if (oldest === void 0) break;
			seen.delete(oldest);
		}
		return previous !== void 0 && now - previous <= ttlMs;
	};
	return { repeat, clear: () => seen.clear(), size: () => seen.size };
}
