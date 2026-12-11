// The composer picker replaces `/mcp only` for the common case: select servers
// where the decision is made, scoped to the Session you are looking at.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFileSync(join(ROOT, relative), 'utf8');

test('the Host can write one Session scope, dropping unknown names', () => {
	const host = read('lib/index.js');
	assert.match(host, /Remote\("sessionScopeSet"\)/, 'the remote exists');
	const body = host.slice(host.indexOf('async sessionScopeSet(request)'), host.indexOf('async sessionScopeClear(request)'));
	assert.match(body, /const known = new Set/, 'names are validated against the table');
	assert.match(body, /persistSessionScope\(sessionId, void 0\)/, 'an empty set clears the scope');
	assert.match(body, /persistSessionScope\(sessionId, servers\)/, 'otherwise it is stored');
	assert.match(read('src/client/remote-contribution.js'), /method: 'sessionScopeSet'/, 'the descriptor exists');
});

test('the picker sits in the composer tool row and portals its popover', () => {
	const picker = read('src/client/McpComposerScope.tsx');
	assert.match(picker, /createPortal/, 'the popover escapes the docked composer');
	assert.match(picker, /document\.body/, 'and portals to the body as the slot requires');
	assert.match(picker, /sessionId/, 'the slot supplies the Session');
	const index = read('src/client/index.ts');
	assert.match(index, /'conversation\.input\.left'/, 'registered in the composer tool row');
	assert.match(index, /setComposerScopeApi\(/, 'its remotes arrive through the module reader');
	assert.match(index, /sessionScopeSet\(\{ sessionId, servers \}\)/, 'a toggle writes the scope');
});

test('the picker applies toggles immediately and refuses an empty set', () => {
	const picker = read('src/client/McpComposerScope.tsx');
	assert.match(picker, /if \(next\.length === 0\) return/, 'unchecking everything is refused (use 全部)');
	assert.match(picker, /void face\.setScope\(sessionId, next\)/, 'each toggle is written at once');
	assert.match(picker, /30_000/, 'and the chip refreshes on its own');
});
