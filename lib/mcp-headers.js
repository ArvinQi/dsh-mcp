/**
 * Header helpers shared by the Host half.
 *
 * Kept dependency-free so the rules can be unit-tested outside a DSH
 * installation (the same reason `tool-search.js` exists).
 */

/**
 * Drop any `Authorization` header from a resolved header map.
 *
 * Why this matters: the MCP SDK writes the OAuth `Authorization` header first
 * and then spreads the transport's configured headers over it
 * (`_commonHeaders()` ends with `new Headers({ ...headers, ...extraHeaders })`),
 * so a manually added header wins. With `oauth: true` a static — usually
 * long-expired — `Bearer` therefore shadows every token the provider
 * refreshes: each request stays 401, the server never mounts, and the
 * re-authorization flow loops. When the provider owns authentication it must
 * be the only writer of that header.
 *
 * @param headers - resolved header name → value.
 * @returns the same map without any `Authorization` entry, in any casing.
 */
export function withoutAuthorization(headers) {
	const kept = {};
	for (const [name, value] of Object.entries(headers ?? {})) {
		if (String(name).toLowerCase() === "authorization") continue;
		kept[name] = value;
	}
	return kept;
}
