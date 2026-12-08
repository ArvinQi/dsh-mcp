// Toolset presets (option A): a preset switches which servers are enabled
// globally, so "写代码 / 写文档" is one click instead of six toggles.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFileSync(join(ROOT, relative), 'utf8');

test('presets live in their own domain and are reached through four remotes', () => {
	const host = read('lib/index.js');
	assert.match(host, /name: "mcp_presets"/, 'own storage domain');
	assert.match(host, /Remote\("presets"\)/, 'list');
	assert.match(host, /Remote\("presetSave"\)/, 'save');
	assert.match(host, /Remote\("presetApply"\)/, 'apply');
	assert.match(host, /Remote\("presetDelete"\)/, 'delete');
	const descriptor = read('src/client/remote-contribution.js');
	for (const method of ['presets', 'presetSave', 'presetApply', 'presetDelete']) {
		assert.match(descriptor, new RegExp(`method: '${method}'`), `${method} is described for the client`);
	}
});

test('applying a preset flips every managed server, not just the listed ones', () => {
	const host = read('lib/index.js');
	const body = host.slice(host.indexOf('async presetApply(request)'), host.indexOf('/**', host.indexOf('async presetApply(request)')));
	assert.match(body, /const shouldEnable = names\.has\(row\.serverName\)/, 'listed servers enable, others do not');
	assert.match(body, /if \(row\.enabled === shouldEnable\) continue/, 'unchanged rows cost no remount');
	assert.match(body, /row\.origin === "cordis"/, 'composition-declared rows are left alone');
	assert.match(body, /await this\.serialize\(id,/, 'mount changes are serialized');
});

test('saving without a server list captures what is enabled now', () => {
	const host = read('lib/index.js');
	assert.match(host, /enabledServerNames\(\)/, 'the current set is read from the table');
	assert.match(host, /presetSave[\s\S]{0,600}enabledServerNames\(\)/, 'and used as the default');
});

test('the page offers one-click chips and can save/delete', () => {
	const section = read('src/client/McpSettingsSection.tsx');
	assert.match(section, /css\.presetBar/, 'the bar is rendered');
	assert.match(section, /applyPreset\(preset\)/, 'a chip applies');
	assert.match(section, /props\.presetSave\(/, 'the current set can be saved');
	assert.match(section, /props\.presetDelete\(/, 'and deleted');
	assert.match(section, /enabledNow\.includes/, 'the active chip is derived from the enabled set');
});
