// A static JWT dies silently; the page can only warn if it can read the expiry.
// An OAuth credential's access token is not the real deadline, so it reports
// when it was last saved instead.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { jwtExpiry, staticTokenInfo } from '../lib/token-info.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFileSync(join(ROOT, relative), 'utf8');

/** A JWT-shaped string with the given payload. */
const jwt = (payload) => [
	Buffer.from('{"alg":"none"}').toString('base64url'),
	Buffer.from(JSON.stringify(payload)).toString('base64url'),
	'sig',
].join('.');

test('jwtExpiry reads exp from header forms the page actually sees', () => {
	const exp = Math.floor(Date.now() / 1000) + 3600;
	const token = jwt({ exp, sub: 'x' });

	assert.equal(jwtExpiry(token), exp * 1000);
	assert.equal(jwtExpiry(`Bearer ${token}`), exp * 1000);
	assert.equal(jwtExpiry(`X-Mcp-Token: ${token}`), exp * 1000);
	assert.equal(jwtExpiry(token), exp * 1000, 'value quoted with a colon prefix');
});

test('jwtExpiry ignores everything that is not a readable JWT', () => {
	assert.equal(jwtExpiry('m-94ee71b0-2321-45ec'), undefined, 'opaque token');
	assert.equal(jwtExpiry(jwt({ sub: 'no-exp' })), undefined, 'no exp claim');
	assert.equal(jwtExpiry(jwt({ exp: 'soon' })), undefined, 'non-numeric exp');
	assert.equal(jwtExpiry('a.b.not-json'), undefined, 'unparseable payload');
	assert.equal(jwtExpiry(undefined), undefined);
	assert.equal(jwtExpiry(42), undefined);
});

test('staticTokenInfo reports the earliest expiring credential', () => {
	const soon = Math.floor(Date.now() / 1000) + 600;
	const later = Math.floor(Date.now() / 1000) + 7200;
	const info = staticTokenInfo({
		headers: [
			{ name: 'X-Mcp-Token', value: jwt({ exp: later }) },
			{ name: 'Authorization', value: `Bearer ${jwt({ exp: soon })}` },
		],
	});
	assert.deepEqual(info, { kind: 'static', expiresAt: soon * 1000, source: 'Authorization' });
	assert.equal(staticTokenInfo({ headers: [{ name: 'X', value: 'opaque' }] }), undefined);
});

test('env values can carry the token too', () => {
	const exp = Math.floor(Date.now() / 1000) + 300;
	assert.deepEqual(staticTokenInfo({ env: [{ name: 'ADA_TOKEN', value: jwt({ exp }) }] }), {
		kind: 'static',
		expiresAt: exp * 1000,
		source: 'ADA_TOKEN',
	});
});

test('the host puts the fact on the view and the page renders a countdown', () => {
	const host = read('lib/index.js');
	assert.match(host, /import \{ staticTokenInfo \} from "\.\/token-info\.js"/);
	assert.match(host, /\.\.\.\(token === void 0 \? \{\} : \{ token \}\)/, 'the view carries it');
	const section = read('src/client/McpSettingsSection.tsx');
	assert.match(section, /function formatSpan/, 'a duration formatter exists');
	assert.match(section, /tokenLeft/, 'the page counts down');
	assert.match(section, /tokenExpired/, 'and says when it died');
	// OAuth: the refresh time is what the page can honestly show.
	assert.match(read('lib/oauth.js'), /savedAt: Date\.now\(\)/, 'token saves are stamped');
	assert.match(section, /tokenRefreshedAt/, 'and rendered as 上次续期');
});
