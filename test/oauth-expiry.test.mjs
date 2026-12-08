// A dead refresh token can never be fixed by retrying: the transport keeps
// failing with `refresh_token is invalid or expired`. The manager must drop the
// credential and hand the user a working "authorize" affordance instead.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const oauth = readFileSync(join(ROOT, 'lib/oauth.js'), 'utf8');
const host = readFileSync(join(ROOT, 'lib/index.js'), 'utf8');

/** The classifier source, evaluated in isolation (lib/oauth.js needs Host deps). */
function classifier() {
	const start = oauth.indexOf('export function isExpiredAuthorizationError');
	const end = oauth.indexOf('/**', start);
	const body = oauth.slice(start, end).replace('export function', 'function');
	return new Function(`${body}; return isExpiredAuthorizationError;`)();
}

test('the classifier recognizes the exact SDK message', () => {
	const isExpired = classifier();
	assert.equal(isExpired(new Error('refresh_token is invalid or expired')), true);
	assert.equal(isExpired(new Error('mcp-client(trip-test): initial connection or tool synchronization failed: refresh_token is invalid or expired')), true);
	assert.equal(isExpired({ code: 'invalid_grant', message: 'boom' }), true);
	assert.equal(isExpired(new Error('token is expired')), true);
});

test('the classifier leaves ordinary failures alone', () => {
	const isExpired = classifier();
	assert.equal(isExpired(new Error('connect ECONNREFUSED 127.0.0.1:9000')), false);
	assert.equal(isExpired(new Error('401 Unauthorized')), false, 'a plain 401 may simply need the flow to start');
	assert.equal(isExpired(null), false);
	assert.equal(isExpired('refresh_token is invalid or expired'), false, 'strings are not errors');
});

test('a dead credential is cleared, not replayed', () => {
	assert.match(oauth, /export async function clearStoredTokens/, 'the tokens are dropped');
	assert.match(oauth, /credentials\.unset\(oauthTokenRef\(serverId\)\)/, 'unset the token record');
	// The client registration must survive: discarding it would re-register on
	// every expiry and leak client entries.
	assert.ok(
		!/clearStoredTokens[\s\S]{0,400}oauthClientRef/.test(oauth),
		'the client registration is kept',
	);
});

test('both mount failure paths recover, and retry at most once', () => {
	const calls = [...host.matchAll(/this\.recoverExpiredAuthorization\(id, row\.serverName, entry, error\)/g)];
	assert.equal(calls.length, 2, 'sync throw and async settle both recover');
	assert.match(host, /entry\.oauthRequired = true;/, 'the page is told to offer authorization');
	assert.match(host, /oauthExpiredHint/, 'the row explains what happened');
	assert.match(host, /expiredRetries/, 'the automatic retry happens once per process');
});

test('both dictionaries carry the expiry hint', () => {
	const locales = readFileSync(join(ROOT, 'lib/host-locales.js'), 'utf8');
	const occurrences = [...locales.matchAll(/^\s*oauthExpiredHint:/gm)].length;
	assert.equal(occurrences, 2);
});
