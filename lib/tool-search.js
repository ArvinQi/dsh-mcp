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
 *
 * Why a second expansion for Chinese: MCP servers publish English names and
 * descriptions (`list_tables`), so a Chinese query scored 0 against every tool
 * no matter how good the bigram split was. {@link expandTokens} adds English
 * equivalents for the CJK words it recognises; the confidence threshold is still
 * computed from the ORIGINAL tokens, so an expansion can only turn a 0 into a
 * hit — it can never make an English query stricter than it is today.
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
 * Chinese word → English equivalents, for tools that only ship English copy.
 *
 * Deliberately a hand-written table rather than a translation service: the
 * vocabulary of tool names is small and stable (verbs like list/get/create and
 * nouns like table/document/issue), and a wrong-but-plausible translation is
 * worse than no translation here — a false strong hit sends the model to a tool
 * that cannot do the job.
 *
 * Both whole words and the single characters inside them are listed: the CJK
 * tokenizer already emits both, and `列出表` should match on `列出` even when it
 * has no entry for the run as a whole.
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const CJK_GLOSSARY = Object.freeze({
	列: ["list"],
	列出: ["list", "enumerate"],
	列表: ["list"],
	清单: ["list"],
	枚举: ["list", "enumerate"],
	查: ["get", "query"],
	查询: ["query", "search", "find"],
	搜索: ["search", "find"],
	检索: ["search", "find"],
	找: ["find", "search"],
	获取: ["get", "fetch"],
	读: ["read", "get"],
	读取: ["read", "get"],
	写: ["write", "create"],
	创建: ["create", "add", "new"],
	新建: ["create", "new"],
	新增: ["create", "add"],
	删除: ["delete", "remove", "drop"],
	移除: ["remove", "delete"],
	更新: ["update", "set", "patch"],
	修改: ["update", "edit", "patch"],
	编辑: ["edit", "update"],
	执行: ["execute", "run", "exec"],
	运行: ["run", "exec", "execute"],
	启动: ["start", "launch"],
	停止: ["stop", "kill"],
	状态: ["status", "state"],
	详情: ["detail", "details", "get"],
	统计: ["stat", "stats", "usage"],
	日志: ["log", "logs"],
	配置: ["config", "configuration", "settings"],
	参数: ["parameter", "argument", "param"],
	表: ["table", "tables"],
	表格: ["table"],
	数据: ["data"],
	数据集: ["dataset", "datasets"],
	库: ["db", "database", "library"],
	数据库: ["database", "db"],
	结构: ["schema", "structure"],
	字段: ["column", "field"],
	行: ["row"],
	索引: ["index"],
	文档: ["document", "docs", "doc"],
	文件: ["file", "files"],
	图片: ["image", "picture"],
	代码: ["code", "source"],
	测试: ["test", "tests"],
	提交: ["commit", "submit"],
	推送: ["push"],
	拉取: ["pull", "fetch"],
	分支: ["branch"],
	合并: ["merge"],
	请求: ["request", "mr", "pr"],
	评审: ["review"],
	流水线: ["pipeline"],
	构建: ["build"],
	发布: ["release", "publish", "deploy"],
	部署: ["deploy", "deployment"],
	仓库: ["repo", "repository"],
	任务: ["task", "job", "todo"],
	消息: ["message", "msg"],
	用户: ["user", "account"],
	账号: ["account", "user"],
	权限: ["permission", "access"],
	服务器: ["server"],
	工具: ["tool", "tools"],
	会话: ["session"],
	工作区: ["workspace"],
	终端: ["terminal", "shell"],
	命令: ["command", "cmd"],
	时间: ["time", "date"],
	天气: ["weather"],
	日历: ["calendar", "event"],
	会议: ["meeting"],
	邮件: ["mail", "email"],
	通知: ["notification", "alert"],
	报表: ["report"],
	指标: ["metric", "metrics"],
	监控: ["monitor", "monitoring"]
});

/**
 * Add English equivalents for recognised CJK tokens.
 *
 * @param {readonly string[]} tokens - output of {@link tokenizeQuery}.
 * @returns {string[]} the original tokens followed by any glossary hits, each
 *   only once. An English-only query comes back unchanged.
 */
export function expandTokens(tokens) {
	const seen = new Set(tokens);
	const expanded = [...tokens];
	for (const token of tokens) {
		const equivalents = CJK_GLOSSARY[token];
		if (equivalents === undefined) continue;
		for (const english of equivalents) {
			if (seen.has(english)) continue;
			seen.add(english);
			expanded.push(english);
		}
	}
	return expanded;
}

/**
 * The query tokens that can match English tool copy: latin runs, plus CJK words
 * the glossary can translate. Bigrams the glossary does not know are dropped
 * from the denominator only — they stay in the matching token list, so a server
 * that publishes Chinese descriptions still matches them.
 * @param {readonly string[]} tokens - output of {@link tokenizeQuery}.
 * @returns {string[]} tokens that could plausibly hit.
 */
export function matchableTokens(tokens) {
	return tokens.filter((token) => CJK_GLOSSARY[token] !== undefined || !/[\u3040-\u30ff\u4e00-\u9fff]/.test(token));
}

/**
 * How many distinct tokens a hit must cover to count as confident.
 *
 * Always computed from the query the model actually typed, never from the
 * glossary-expanded list: expansion adds tokens, and a coverage rule that grew
 * with them would make every Chinese query harder instead of easier.
 * @param {number} tokenCount - number of original query tokens.
 * @returns {number} minimum distinct matched tokens for a confident hit.
 */
export function requiredCoverage(tokenCount) {
	return Math.max(1, Math.ceil((tokenCount * 2) / 3));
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
 * @param {string[]} tokens - output of {@link tokenizeQuery}, optionally
 *   glossary-expanded by {@link expandTokens}.
 * @param {{ name: string, server?: string, description?: string, aliases?: readonly string[] }} entry - one tool.
 * @param {number} [required] - distinct tokens a confident hit must cover;
 *   defaults to {@link requiredCoverage} of `tokens.length`. Callers that
 *   expanded the tokens must pass the coverage of the ORIGINAL query here.
 * @returns {{ score: number, matched: number, strong: boolean }} `score` is 0
 *   when nothing matched, `matched` counts distinct tokens that hit anywhere,
 *   and `strong` says the match covers the query.
 */
export function matchTool(tokens, entry, required) {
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
	const needed = typeof required === "number" && required > 0 ? required : requiredCoverage(tokens.length);
	const distinct = new Set(tokens).size;
	return { score, matched, strong: distinct > 0 && (aliasHit || matched >= needed) };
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
	// Chinese queries only match because of the glossary: the servers publish
	// English names. Coverage is therefore measured against the tokens that have
	// any chance of matching English copy — English words plus the CJK words the
	// glossary knows. Counting an untranslatable bigram (出表) would make every
	// Chinese query fail its own coverage test no matter how good the hit is.
	const matching = expandTokens(tokens);
	const required = requiredCoverage(matchableTokens(tokens).length);
	const strong = [];
	const weak = [];
	for (const tool of scoped) {
		const serverName = serverOf ? serverOf(tool.name) : String(tool.server ?? "");
		const { score, strong: confident } = matchTool(matching, {
			name: tool.name,
			server: serverName,
			description: tool.description,
			aliases: aliasesOf ? aliasesOf(serverName) : undefined
		}, required);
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
