/**
 * `mcp_tool_search` matching rules.
 *
 * The regression these lock down: a Chinese query has no spaces, so plain
 * `split(/\W+/)` produced one token that could never match an English tool
 * description — the model "searched" and got nothing. CJK bigrams plus
 * operator aliases are what make a Chinese habit find an English tool.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createQueryGuard, matchTool, rankMatches, rankTools, scoreTool, tokenizeQuery } from "../lib/tool-search.js";

/** A small pool shaped like the Host's tool snapshot. */
const POOL = [
	{
		name: "mcp__gitlab-mcp__create_merge_request",
		description: "Create a merge request in a GitLab project",
		parameters: { type: "object" },
	},
	{
		name: "mcp__gitlab-mcp__list_pipelines",
		description: "List CI pipelines of a project",
		parameters: { type: "object" },
	},
	{
		name: "mcp__feishu-mcp__fetch-doc",
		description: "读取飞书文档正文",
		parameters: { type: "object" },
	},
];

const serverOf = (name) => name.slice(5, name.indexOf("__", 5));

test("a Chinese phrase is split into bigrams instead of one opaque token", () => {
	const tokens = tokenizeQuery("提交代码");
	assert.ok(tokens.includes("提交"), "the bigram 提交 must be searchable");
	assert.ok(tokens.includes("代码"), "the bigram 代码 must be searchable");
});

test("latin queries keep whole words and drop punctuation", () => {
	assert.deepEqual(tokenizeQuery("gitlab, merge-request!"), ["gitlab", "merge", "request"]);
	assert.deepEqual(tokenizeQuery("   "), []);
});

test("a Chinese description matches a Chinese query", () => {
	const tokens = tokenizeQuery("飞书文档");
	assert.ok(scoreTool(tokens, {
		name: "mcp__feishu-mcp__fetch-doc",
		server: "feishu-mcp",
		description: "读取飞书文档正文",
	}) > 0);
});

test("aliases make a Chinese habit find an English tool", () => {
	const tokens = tokenizeQuery("提交");
	assert.equal(scoreTool(tokens, {
		name: "mcp__gitlab-mcp__create_merge_request",
		server: "gitlab-mcp",
		description: "Create a merge request in a GitLab project",
	}), 0, "without aliases an English description does not match");
	assert.ok(scoreTool(tokens, {
		name: "mcp__gitlab-mcp__create_merge_request",
		server: "gitlab-mcp",
		description: "Create a merge request in a GitLab project",
		aliases: ["提交", "MR"],
	}) > 0, "an operator alias supplies the missing vocabulary");
});

test("rankTools scopes to one server before scoring", () => {
	const ranked = rankTools(POOL, "pipeline", { serverOf });
	assert.deepEqual(ranked.map((tool) => tool.name), ["mcp__gitlab-mcp__list_pipelines"]);
	const scopedOut = rankTools(POOL, "pipeline", { serverOf, server: "feishu-mcp" });
	assert.deepEqual(scopedOut, [], "a server scope that cannot match returns nothing");
});

test("rankTools honours the limit and keeps pool order on ties", () => {
	const many = Array.from({ length: 30 }, (_, index) => ({
		name: `mcp__srv__tool_${String(index).padStart(2, "0")}`,
		description: "shared keyword",
	}));
	const ranked = rankTools(many, "shared", { limit: 5, serverOf: () => "srv" });
	assert.equal(ranked.length, 5);
	assert.deepEqual(ranked.map((tool) => tool.name), many.slice(0, 5).map((tool) => tool.name));
});

test("rankTools returns nothing when no token matches", () => {
	assert.deepEqual(rankTools(POOL, "nonexistent-phrase", { serverOf }), []);
});

/**
 * Issue #29: a query with no matching tool used to return unrelated tools
 * labelled "hot-enabled, callable next request", so the model kept searching
 * instead of concluding the tool does not exist. Confidence is now decided by
 * how much of the query a tool covers, not by any single shared word.
 */
test("a generic word in a tool name does not make a three-word query confident", () => {
	const pool = [
		{ name: "mcp__iquality-mcp__feedback-list", description: "按条件分页查询反馈列表" },
		{ name: "mcp__bat-mcp__alert-list", description: "查询告警列表，支持时间范围与告警等级" },
	];
	const { strong, weak } = rankMatches(pool, "ssh list servers");
	assert.deepEqual(strong, [], "nothing matches ssh, so nothing may be hot-enabled");
	assert.ok(weak.length > 0, "the partial matches are still offered as leads");
	// rankTools keeps its single-list shape but prefers confident hits.
	assert.ok(rankTools(pool, "ssh list servers").length > 0);
});

test("a complete match is confident, even on one word", () => {
	const pool = [{ name: "mcp__notes-mcp__list_notes", description: "List your notes" }];
	const { strong, weak } = rankMatches(pool, "list");
	assert.deepEqual(strong.map((tool) => tool.name), ["mcp__notes-mcp__list_notes"]);
	assert.deepEqual(weak, []);
});

test("Chinese alias coverage makes a query confident", () => {
	const pool = [{ name: "mcp__feishu-mcp__fetch-doc", description: "Read a document" }];
	const options = { serverOf, aliasesOf: () => ["飞书", "文档"] };
	const { strong, weak } = rankMatches(pool, "飞书文档", options);
	assert.deepEqual(strong.map((tool) => tool.name), ["mcp__feishu-mcp__fetch-doc"]);
	assert.deepEqual(weak, []);
});

test("rankMatches keeps confident hits ahead of weak ones", () => {
	const pool = [
		{ name: "mcp__notes-mcp__list_notes", description: "List your notes" },
		{ name: "mcp__other-mcp__list_things", description: "List things" },
	];
	const { strong, weak } = rankMatches(pool, "list notes");
	assert.deepEqual(strong.map((tool) => tool.name), ["mcp__notes-mcp__list_notes"]);
	assert.deepEqual(weak.map((tool) => tool.name), ["mcp__other-mcp__list_things"]);
	assert.deepEqual(rankTools(pool, "list notes").map((tool) => tool.name), ["mcp__notes-mcp__list_notes"]);
});

/**
 * Issue #29's loop survived a better answer: a model sure the tool exists
 * retries the same words. The guard turns the second identical search into a
 * terminal answer, and expires so a legitimate repeat still works later.
 */
test("the same query is answered once, then short-circuited within the TTL", () => {
	const guard = createQueryGuard({ ttlMs: 60_000 });
	const t0 = 1_000;
	assert.equal(guard.repeat("ssh list servers", t0), false, "first search is answered");
	assert.equal(guard.repeat("ssh list servers", t0 + 5_000), true, "the retry is short-circuited");
	// The retry refreshed the timestamp, so expiry counts from that retry.
	assert.equal(guard.repeat("ssh list servers", t0 + 66_000), false, "a repeat after the TTL is answered again");
});

test("a different query and a blank query are not short-circuited", () => {
	const guard = createQueryGuard({ ttlMs: 60_000 });
	const t0 = 5_000;
	guard.repeat("list notes", t0);
	assert.equal(guard.repeat("list pipelines", t0 + 1_000), false);
	assert.equal(guard.repeat("", t0 + 1_000), false, "a blank key never trips the guard");
});

test("the guard is bounded", () => {
	const guard = createQueryGuard({ ttlMs: 60_000, limit: 2 });
	guard.repeat("a", 1_000);
	guard.repeat("b", 1_001);
	guard.repeat("c", 1_002);
	assert.ok(guard.size() <= 2);
});

test("the mcp prefix never counts towards coverage (issue #29)", () => {
	assert.deepEqual(tokenizeQuery("mcp ssh list"), ["ssh", "list"], "the namespace prefix is dropped");
	const pool = [{ name: "mcp__iquality-mcp__feedback-list", description: "按条件分页查询反馈列表" }];
	const { strong } = rankMatches(pool, "mcp ssh list");
	assert.deepEqual(strong, [], "`mcp` + `list` must not pass for an ssh query");
});

// A Chinese query against English-only tools used to score 0 for every entry:
// server names and descriptions are English, so the bigrams matched nothing.
// The glossary supplies the equivalent, and the confidence threshold is still
// that of the original query, so a Chinese query can only become findable — an
// English query keeps exactly the behaviour it had.
const DEX_POOL = [
	{ name: "mcp__dexsql-android-dex__list_tables", description: "List tables in a dataset", parameters: {} },
	{ name: "mcp__dexsql-android-dex__list_datasets", description: "List datasets", parameters: {} },
	{ name: "mcp__dexsql-android-dex__get_table_schema", description: "Get the schema of a table", parameters: {} },
];

test("a Chinese verb finds the English tool it names", () => {
	const { strong } = rankMatches(DEX_POOL, "列出表", { serverOf });
	assert.equal(strong[0]?.name, "mcp__dexsql-android-dex__list_tables", "列出表 must reach list_tables");
});

test("a Chinese noun phrase reaches the matching tool rather than nothing", () => {
	const { strong } = rankMatches(DEX_POOL, "列出数据集", { serverOf });
	assert.equal(strong[0]?.name, "mcp__dexsql-android-dex__list_datasets");
	const schema = rankMatches(DEX_POOL, "查表结构", { serverOf });
	assert.ok(
		schema.strong.some((tool) => tool.name === "mcp__dexsql-android-dex__get_table_schema"),
		"查表结构 must reach get_table_schema, got " + schema.strong.map((tool) => tool.name).join(", "),
	);
});

test("expansion never makes an English query stricter", () => {
	const english = rankMatches(DEX_POOL, "list tables", { serverOf });
	const ids = english.strong.map((tool) => tool.name);
	assert.ok(ids.includes("mcp__dexsql-android-dex__list_tables"));
	// An English query has no CJK tokens, so the expanded list is the original one.
	assert.deepEqual(
		rankMatches(DEX_POOL, "list tables", { serverOf }).tokens,
		tokenizeQuery("list tables"),
	);
});

test("an unrecognised Chinese phrase still refuses to guess", () => {
	const { strong } = rankMatches(DEX_POOL, "翻跟头", { serverOf });
	assert.deepEqual(strong, [], "no glossary hit means no confident hit");
});
