// "You only find out once you open the page" — two halves: the Host reports
// which servers are broken, and the rail icon shows a dot without opening it.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFileSync(join(ROOT, relative), 'utf8');

test('the Host exposes health and retries failed mounts on a timer', () => {
	const host = read('lib/index.js');
	assert.match(host, /Remote\("health"\)/, 'health is a remote');
	assert.match(host, /^\t\thealth\(\) \{/m, 'the snapshot method exists');
	assert.match(host, /if \(mount\.oauthRequired === true\) needsAuth\.push/, 'authorization is reported separately');
	assert.match(host, /else down\.push\(row\.serverName\)/, 'and broken servers as down');
	assert.match(host, /setInterval\(\(\) => this\.healthTick\(\), HEALTH_TICK_MS\)/, 'the tick runs on a timer');
	assert.match(host, /clearInterval\(healthTimer\)/, 'and is disposed with the plugin');
	assert.match(host, /healthAttempts/, 'retries are throttled per server');
});

test('the rail icon is hook-free and draws a dot from a module snapshot', () => {
	const icon = read('src/client/McpIcon.tsx');
	const index = read('src/client/index.ts');
	// The shell renders rail icons as plain functions: a hook here throws
	// "Invalid hook call" and the whole cell goes inactive (that is how the icon
	// once vanished from the sidebar).
	assert.ok(!/useState|useEffect/.test(icon), 'the icon component has no hooks');
	assert.match(icon, /export function setHealthSnapshot/, 'the badge reads a module snapshot');
	assert.match(icon, /props\.active !== true/, 'an open panel shows no dot');
	assert.match(icon, /position: 'absolute'/, 'the dot is overlaid on the glyph');
	assert.match(icon, /needsAuth > 0 \? '#e8a317' : '#d92d20'/, 'action-needed vs broken use different colours');
	assert.match(index, /setInterval\(\(\) => \{/, 'the plugin polls for it');
	assert.match(index, /setHealthSnapshot\(/, 'and pushes snapshots in');
});

test('the icon registration stays a plain component', () => {
	const index = read('src/client/index.ts');
	// A wrapper arrow that called McpIcon() was the bug: it ran the icon's body
	// outside the shell's render. The component itself is registered.
	assert.match(index, /\}, McpIcon\)/, 'the component itself is registered');
	assert.match(read('src/client/remote-contribution.js'), /method: 'health'/, 'the descriptor exists');
	assert.match(index, /health: async \(\) => unwrap\(\(\) => manager\.health\(\)\)/, 'the inject face exposes it');
});
