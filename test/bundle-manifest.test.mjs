/**
 * The package installs as a DSH bundle: `dsh plugin add` and the Web plugin
 * manager treat a package as a profile layer only when its manifest declares
 * `dsh.bundle.patch` — without it the client refuses the install with
 * "declares no dsh.bundle", and the CLI installs it as a plain dependency that
 * never enters the running composition.
 *
 * The declared patch must exist, must ship in the published tarball (`files`),
 * and must insert exactly the row both halves are loaded through: the host
 * manager, and — because the row's package declares `dsh.client` — the browser
 * settings page.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
const declared = manifest.dsh?.bundle?.patch;
const patchFiles = typeof declared === "string" ? [declared] : declared;

test("the manifest declares a bundle layer that ships its patch", () => {
	assert.ok(
		Array.isArray(patchFiles) && patchFiles.length > 0,
		"dsh.bundle.patch must be a path or a non-empty list of paths",
	);
	for (const file of patchFiles) {
		assert.equal(typeof file, "string", "every declared patch file is a path");
		assert.ok(existsSync(join(ROOT, file)), `${file} must exist`);
		const shipped = (manifest.files ?? []).map((entry) => entry.replace(/^\.\//, ""));
		assert.ok(shipped.includes(file.replace(/^\.\//, "")), `${file} must be listed in package.json files`);
	}
	assert.equal(manifest.dsh?.client?.platform, "web", "the row's package carries the web client half");
});

test("the bundle patch inserts the plugin's own row", async (context) => {
	let loadYaml;
	try {
		({ load: loadYaml } = await import("js-yaml"));
	} catch {
		context.skip("js-yaml resolves only inside a DSH installation; run npm test there to check the patch");
		return;
	}
	const document = loadYaml(await readFile(join(ROOT, patchFiles[0]), "utf8"));
	const rows = (document ?? []).flatMap((entry) => (Array.isArray(entry?.insert) ? entry.insert : []));
	assert.deepEqual(rows, [{ id: manifest.name, name: manifest.name }]);
});

test("engines.dsh and dsh.supported declare DSH 0.4 support and stay in sync", () => {
	assert.equal(typeof manifest.engines?.dsh, "string");
	assert.equal(manifest.engines.dsh, manifest.dsh?.supported);
	assert.match(manifest.engines.dsh, /\^0\.4\.0-rc\.1/, "running prerelease 0.4.0-rc.1 must be inside the declared range");
});

test("every host bare import is either a declared dependency or a declared peerDependency", async () => {
	// DSH's routeLinked intercepts bare imports from a `link:`-installed plugin
	// into the installation's own modules ONLY for names listed in the linked
	// package's `peerDependencies`; anything else resolves natively from the
	// linked directory and fails with ERR_MODULE_NOT_FOUND for `@deepseek-ai/*`.
	// Keep them in peerDependencies (never dependencies, which would make pnpm
	// fetch a second Cordis copy from npm) and assert full coverage here.
	const { readdir, readFile: readText } = await import("node:fs/promises");
	const deps = new Set(Object.keys(manifest.dependencies ?? {}));
	const peers = new Set(Object.keys(manifest.peerDependencies ?? {}));
	const files = (await readdir(join(ROOT, "lib"))).filter((name) => name.endsWith(".js") && name !== "client.js");
	const required = new Set();
	for (const file of files) {
		const raw = await readText(join(ROOT, "lib", file), "utf8");
		const text = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
		for (const match of text.matchAll(/from\s+["']([^"./][^"']*)["']|import\(\s*["']([^"./][^"']*)["']\s*\)/g)) {
			const specifier = match[1] ?? match[2];
			if (specifier.startsWith("node:")) continue;
			const pkg = specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : specifier.split("/")[0];
			required.add(pkg);
		}
	}
	for (const pkg of required) {
		assert.ok(deps.has(pkg) || peers.has(pkg), `${pkg} must be declared in dependencies or peerDependencies`);
		if (pkg.startsWith("@deepseek-ai/")) assert.ok(peers.has(pkg), `${pkg} must be a peerDependency so linked installs resolve DSH's own copy`);
	}
	assert.ok(peers.has("js-yaml") || deps.has("js-yaml"), "js-yaml must be declared for linked installs");
});
