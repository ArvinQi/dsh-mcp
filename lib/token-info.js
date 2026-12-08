/**
 * Token expiry facts for the management page.
 *
 * Two very different credentials look identical in the UI today, and both fail
 * the same silent way: a static header token (a JWT with an `exp`) simply stops
 * working, and an OAuth access token dies quietly until the refresh token goes
 * too. The page can only warn about that if it can see the expiry, so this
 * module turns whatever a server carries into one small fact:
 *
 *   { kind: 'static', expiresAt, source }   — a JWT found in a header/env value
 *   { kind: 'oauth', expiresAt, lastRefreshAt } — the stored OAuth credential
 *
 * Pure and dependency-free: no Host context, no network.
 * @module dsh-mcp/token-info
 */

/** Base64url decode a JWT segment to UTF-8 text (no padding required). */
function decodeSegment(segment) {
	const padded = segment.replace(/-/g, "+").replace(/_/g, "/");
	const text = Buffer.from(padded, "base64").toString("utf8");
	// A JWT segment is JSON; anything else is not a token we can read.
	return JSON.parse(text);
}

/**
 * Read the `exp` claim out of a JWT-shaped string, or undefined.
 *
 * Values are usually pasted with a prefix (`Bearer …`, `X-Mcp-Token: …`), so the
 * candidate is taken from the last whitespace/colon-separated run of three
 * dot-separated base64url segments.
 * @param {unknown} value - a header or env value.
 * @returns {number | undefined} expiry in milliseconds since epoch.
 */
export function jwtExpiry(value) {
	if (typeof value !== "string" || value.length === 0) return undefined;
	const candidates = value.split(/[\s,;"']+/).filter((part) => part.split(".").length === 3);
	for (const candidate of candidates) {
		const segments = candidate.split(".");
		if (segments.length !== 3) continue;
		try {
			const payload = decodeSegment(segments[1]);
			const exp = payload?.exp;
			if (typeof exp === "number" && Number.isFinite(exp) && exp > 0) return exp * 1000;
		} catch {
			// Not a JWT after all; try the next candidate.
		}
	}
	return undefined;
}

/**
 * Describe the static token one server carries, when it carries one.
 *
 * Only the earliest expiry is reported: a server with several expiring headers
 * breaks as soon as the first one does.
 * @param {{ readonly headers?: readonly { readonly name: string, readonly value: string }[], readonly env?: readonly { readonly name: string, readonly value?: string }[] }} row
 * @returns {{ kind: "static", expiresAt: number, source: string } | undefined}
 */
export function staticTokenInfo(row) {
	const headers = Array.isArray(row?.headers) ? row.headers : [];
	const env = Array.isArray(row?.env) ? row.env : [];
	let found;
	for (const header of headers) {
		const expiresAt = jwtExpiry(header?.value);
		if (expiresAt === undefined) continue;
		if (found === undefined || expiresAt < found.expiresAt) {
			found = { kind: "static", expiresAt, source: header.name };
		}
	}
	for (const entry of env) {
		const expiresAt = jwtExpiry(entry?.value);
		if (expiresAt === undefined) continue;
		if (found === undefined || expiresAt < found.expiresAt) {
			found = { kind: "static", expiresAt, source: entry.name };
		}
	}
	return found;
}
