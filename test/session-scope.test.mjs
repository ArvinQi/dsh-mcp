// Per-Session tool scope (option A of the mid-term plan): a Session with a
// scope row sees only the servers it lists; Sessions without one follow the
// global setting. Admission is decided per model step, so no re-registration.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { installAdmissionGate } from '../lib/tool-admission.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFileSync(join(ROOT, relative), 'utf8');

/** A tools registry with the admission seam, recording what it received. */
function fakeTools() {
	const registered = new Map();
	return {
		registered,
		resolve() {},
		register(definition, options) {
			registered.set(definition.name, options?.when);
			return () => registered.delete(definition.name);
		},
	};
}

test('the gate forwards the step context to the admission decision', async () => {
	const tools = fakeTools();
	const seen = [];
	installAdmissionGate(tools, (name, context) => {
		seen.push([name, context?.agent?.id]);
		return true;
	});
	tools.register({ name: 'mcp__a__t', description: '', parameters: {}, output: { schema: {}, render: () => [] } }, {});
	const when = tools.registered.get('mcp__a__t');
	await when({ agent: { id: 'session-1' } });
	assert.deepEqual(seen, [['mcp__a__t', 'session-1']]);
});

test('a Session scope narrows admission to its own servers', async () => {
	const tools = fakeTools();
	const scopes = new Map([['s1', new Set(['alpha'])]]);
	// Mirrors the manager's predicate: scope first, then the usual rules.
	installAdmissionGate(tools, (name, context) => {
		const scope = scopes.get(context?.agent?.id);
		const server = name.slice(5).split('__')[0];
		return scope === undefined || scope.has(server);
	});
	tools.register({ name: 'mcp__alpha__t', description: '', parameters: {}, output: { schema: {}, render: () => [] } }, {});
	tools.register({ name: 'mcp__beta__t', description: '', parameters: {}, output: { schema: {}, render: () => [] } }, {});
	const alpha = tools.registered.get('mcp__alpha__t');
	const beta = tools.registered.get('mcp__beta__t');

	assert.equal(await alpha({ agent: { id: 's1' } }), true, 'a listed server is admitted in its Session');
	assert.equal(await beta({ agent: { id: 's1' } }), false, 'an unlisted server is hidden in that Session');
	assert.equal(await beta({ agent: { id: 's2' } }), true, 'another Session keeps the global behaviour');
	assert.equal(await beta(undefined), true, 'a call outside a Session is not scoped');
});

test('scopes live in their own domain, keyed by Session, and the command drives them', () => {
	const host = read('lib/index.js');
	assert.match(host, /const mcpScopeDomainSpec = defineDomain\(\{\s*name: "mcp_scope"/, 'own storage domain');
	assert.match(host, /this\.sessionScopes\.set\(sessionId, new Set\(wanted\)\)/, 'the command writes the mirror');
	assert.match(host, /await this\.scopeTable\.put\(sessionId, \{/, 'and persists per Session');
	assert.match(host, /await this\.scopeTable\.delete\(sessionId\)/, 'off removes the row');
	assert.match(host, /case "only":/, '/mcp only exists');
	// The admission predicate must consult the scope before the global rules.
	assert.match(host, /this\.sessionScopes\?\.get\(sessionId\)/, 'admission reads the Session scope');
});

test('both dictionaries carry the scope copy', () => {
	const locales = read('lib/host-locales.js');
	for (const key of ['commandOnlySet', 'commandOnlyCurrent', 'commandOnlyGlobal', 'commandOnlyCleared', 'commandOnlyUnknown', 'commandOnlyNoSession']) {
		const occurrences = [...locales.matchAll(new RegExp(`^\\s*${key}:`, 'gm'))].length;
		assert.equal(occurrences, 2, `${key} must exist in zh and en`);
	}
});

test('usage counters are written through the table put() API', () => {
	// The table exposes get/put/entries/delete — create/update do not exist, and
	// the earlier version silently never persisted anything.
	const host = read('lib/index.js');
	assert.match(host, /this\.statsTable\.put\(STATS_KEY, record\)/);
	assert.ok(!host.includes('statsTable.create('), 'no non-existent create() call');
});

test('the page can read usage and scopes, and clear one scope', () => {
	const descriptor = read('src/client/remote-contribution.js');
	const section = read('src/client/McpSettingsSection.tsx');
	const host = read('lib/index.js');
	for (const method of ['stats', 'statsReset', 'sessionScopes', 'sessionScopeClear']) {
		assert.match(descriptor, new RegExp(`method: '${method}'`), `${method} is described for the client`);
	}
	assert.match(host, /Remote\("stats"\)/, 'host exposes stats');
	assert.match(host, /Remote\("sessionScopes"\)/, 'host exposes the scope list');
	// Wire names are decoupled from the class members: `this.stats` is the store,
	// so the reader method cannot be called `stats`.
	assert.match(host, /_toolStats_decorators = \[Remote\("stats"\)\]/, 'the wire name is stats');
	assert.match(host, /name: "toolStats"/, 'the member is toolStats — this.stats is the store');
	assert.match(section, /statsByName/, 'the tooltip uses the usage map');
	assert.match(section, /props\.sessionScopeClear\(/, 'a scope can be cleared from the page');
	assert.match(section, /css\.scopeBlock/, 'scopes are shown read-only');
});
