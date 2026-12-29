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
	assert.match(body, /persistSessionScope\(sessionId, void 0\)/, 'an absent list clears the scope');
	assert.match(body, /persistSessionScope\(sessionId, given\)/, 'otherwise it is stored (an empty array too)');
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

test('the picker applies toggles immediately and permits an empty set', () => {
	const picker = read('src/client/McpComposerScope.tsx');
	assert.match(picker, /apply\(active\.includes\(name\) \? active\.filter/, 'a tag toggles membership');
	assert.match(picker, /next\.length === total && total > 0 \? undefined : next/, 'selecting everything follows the global set');
	assert.match(picker, /void write\.then\(/, 'each toggle is written at once');
	assert.match(picker, /30_000/, 'and the chip refreshes on its own');
});

test('toggling a tag changes no geometry, so the row cannot jump', () => {
	// The first version bolded the selected pill; bolder text measured wider and
	// shoved its neighbours aside on every click.
	const css = read('src/client/McpComposerScope.module.css');
	const rule = (name) => css.slice(css.indexOf(`.tags .${name} {`), css.indexOf('}', css.indexOf(`.tags .${name} {`)));
	const base = rule('tag');
	const selected = rule('tagOn');
	assert.match(base, /border: 1px solid/, 'the base pill carries the border');
	for (const property of ['border-width', 'border:', 'padding', 'font-size', 'line-height', 'font-weight', 'letter-spacing']) {
		assert.ok(!selected.includes(property), `selection must not change ${property}`);
	}
	assert.match(selected, /border-color:/, 'only the colour moves');
});

test('the footer button flips between select-all and turn-all-off', () => {
	const picker = read('src/client/McpComposerScope.tsx');
	const locales = read('src/client/locales.ts');
	assert.match(picker, /const allOn = total > 0 && active\.length === total/, 'the state is derived from the tag set');
	assert.match(picker, /apply\(allOn \? \[\] : enabled\.map/, 'all-on turns everything off, otherwise it selects all');
	assert.match(picker, /allOn \? face\.text\('clearAll'\) : face\.text\('selectAll'\)/, 'the label states the action');
  assert.ok(locales.includes("scopeComposerClearAll: '全部关闭'"), 'zh copy');
  assert.ok(locales.includes("scopeComposerSelectAll: '全部选中'"), 'zh copy for the other direction');
});

test('the client reads the Remote namespace through the DSH 0.4 colon service key', () => {
  const source = read('src/client/index.ts');
  assert.match(source, /ctx\.get\('remote:mcpManager'\)/, 'source uses the colon key');
  assert.doesNotMatch(source, /ctx\.get\(['"]remote\.mcpManager['"]\)/, 'no legacy dotted ctx.get key');
  const bundle = read('lib/client.js');
  assert.ok(bundle.includes('"remote:mcpManager"') || bundle.includes("'remote:mcpManager'"), 'built client bundle uses the colon key');
});
