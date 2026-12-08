// Usage accounting for MCP tools (lib/tool-stats.js).
//
// This is the first half of the mid-term batch (per-tool usage statistics):
// counters must be cheap enough to run on the tool-call path and forgiving
// enough that a corrupt stored row costs counters, never the plugin.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { createToolStats, formatStatsReport } from '../lib/tool-stats.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** A stats store with a controllable clock. */
function store(historyLimit) {
	let clock = 1_000;
	const stats = createToolStats({ now: () => clock, historyLimit });
	return {
		stats,
		tick(ms) { clock += ms; },
		get clock() { return clock; },
	};
}

test('record() accumulates calls, errors, average and last duration', () => {
	const { stats, tick } = store();
	stats.record('mcp__a__search', { ms: 10, ok: true });
	tick(5);
	stats.record('mcp__a__search', { ms: 30, ok: false });

	const [tool] = stats.snapshot().tools;
	assert.equal(tool.name, 'mcp__a__search');
	assert.equal(tool.calls, 2);
	assert.equal(tool.errors, 1);
	assert.equal(tool.avgMs, 20);
	assert.equal(tool.lastMs, 30);
	assert.equal(tool.failureRate, 50);
	assert.equal(tool.lastAt, 1_005);
});

test('tools are ordered by calls, then by most recent use', () => {
	const { stats, tick } = store();
	stats.record('mcp__a__once', { ms: 1, ok: true });
	tick(1);
	stats.record('mcp__a__often', { ms: 1, ok: true });
	stats.record('mcp__a__often', { ms: 1, ok: true });
	tick(1);
	stats.record('mcp__b__tie', { ms: 1, ok: true });

	const names = stats.snapshot().tools.map((tool) => tool.name);
	assert.deepEqual(names, ['mcp__a__often', 'mcp__b__tie', 'mcp__a__once']);
});

test('record() never throws on junk input (it runs on the call path)', () => {
	const { stats } = store();
	assert.doesNotThrow(() => stats.record(''));
	assert.doesNotThrow(() => stats.record(null));
	assert.doesNotThrow(() => stats.record('mcp__a__t', { ms: Number.NaN, ok: 'yes' }));
	const [tool] = stats.snapshot().tools;
	assert.equal(tool.calls, 1, 'only the valid name is accounted');
	assert.equal(tool.avgMs, 0, 'a non-numeric duration falls back to 0');
});

test('the recent ring is bounded and newest-first', () => {
	const { stats, tick } = store(3);
	for (const name of ['mcp__a__1', 'mcp__a__2', 'mcp__a__3', 'mcp__a__4']) {
		stats.record(name, { ms: 1, ok: true });
		tick(1);
	}
	const recent = stats.snapshot({ recent: 10 }).recent;
	assert.equal(recent.length, 3);
	assert.equal(recent[0].name, 'mcp__a__4');
	assert.equal(recent[2].name, 'mcp__a__2');
});

test('snapshot() can filter by prefix without losing the totals', () => {
	const { stats } = store();
	stats.record('mcp__a__x', { ms: 2, ok: true });
	stats.record('mcp__b__y', { ms: 2, ok: true });
	const onlyA = stats.snapshot({ filter: (name) => name.startsWith('mcp__a__') });
	assert.deepEqual(onlyA.tools.map((tool) => tool.name), ['mcp__a__x']);
	assert.equal(onlyA.totalCalls, 1);
});

test('dehydrate()/restore() round-trip and survive a malformed row', () => {
	const { stats } = store();
	stats.record('mcp__a__t', { ms: 7, ok: true });
	const saved = stats.dehydrate();

	const next = createToolStats();
	assert.equal(next.restore(saved), 1);
	assert.equal(next.snapshot().tools[0].calls, 1);

	// A hand-edited row must degrade per entry, not throw.
	const tolerant = createToolStats();
	assert.doesNotThrow(() => tolerant.restore({ tools: { 'mcp__a__ok': { calls: 2, errors: 'no', totalMs: 4 }, 'mcp__b__bad': null } }));
	assert.equal(tolerant.size, 1);
	const [tool] = tolerant.snapshot().tools;
	assert.equal(tool.calls, 2);
	assert.equal(tool.errors, 0);
	assert.equal(tolerant.restore(null), 0);
	assert.equal(tolerant.restore('nonsense'), 0);
});

test('reset() clears totals and history', () => {
	const { stats } = store();
	stats.record('mcp__a__t', { ms: 1, ok: true });
	stats.reset();
	assert.equal(stats.size, 0);
	assert.deepEqual(stats.snapshot({ recent: 5 }).recent, []);
});

test('formatStatsReport renders a short name, counts and average', () => {
	const { stats } = store();
	stats.record('mcp__octop__memory_search', { ms: 12, ok: true });
	const text = formatStatsReport(stats.snapshot(), {
		header: '{count} tools / {total} calls',
		line: '- {name} {calls}x avg{avg}ms err{errors}',
		empty: 'none',
		total: '',
	});
	assert.equal(text, '1 tools / 1 calls\n- octop · memory_search 1x avg12ms err0');
});

test('formatStatsReport says so when nothing ran yet', () => {
	const { stats } = store();
	const text = formatStatsReport(stats.snapshot(), {
		header: 'h',
		line: '- {name}',
		empty: 'no calls yet',
		total: '',
	});
	assert.equal(text, 'h\nno calls yet');
});

test('the host records every call and persists on a debounce', () => {
	const host = readFileSync(join(ROOT, 'lib/index.js'), 'utf8');
	// The observer must be installed on the manager, not on the client config
	// (that config is data: serialized and `!!js`-patched, so it cannot carry a
	// callback).
	assert.match(host, /mcpClient\.setExecutionObserver\(/, 'the manager installs the observer');
	assert.match(host, /this\.stats\.record\(name, timing\)/, 'the observer feeds the store');
	assert.match(host, /scheduleStatsFlush\(\) \{[\s\S]{0,200}setTimeout/, 'writes are debounced');
	assert.match(host, /mcpStatsDomainSpec/, 'counters live in their own domain');
	assert.match(host, /case "stats":/, 'the /mcp stats command exists');

	const client = readFileSync(join(ROOT, 'lib/mcp-client.js'), 'utf8');
	assert.match(client, /export \{ Config, apply, inject, name, probeConnection, setExecutionObserver \}/);
	// Timed wrapper: both outcomes are reported, and the result/error passes through.
	assert.match(client, /executionObserver\?\.\(publicName, \{ ms: Date\.now\(\) - startedAt, ok: true \}\)/, 'success is timed');
	assert.match(client, /executionObserver\?\.\(publicName, \{ ms: Date\.now\(\) - startedAt, ok: false \}\)/, 'failure is timed');
});

test('both host dictionaries carry the stats copy', () => {
	const locales = readFileSync(join(ROOT, 'lib/host-locales.js'), 'utf8');
	for (const key of ['commandStatsHeader', 'commandStatsLine', 'commandStatsEmpty', 'commandStatsReset']) {
		const occurrences = [...locales.matchAll(new RegExp(`^\\s*${key}:`, 'gm'))].length;
		assert.equal(occurrences, 2, `${key} must exist in zh and en`);
	}
});
