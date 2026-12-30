/**
 * Build the dsh-mcp client bundle.
 *
 * Produces lib/client.js in the exact wire format the DSH web shell expects:
 * a CJS factory handed to window.__ModuleLoader__.load({ id, factory }), with
 * platform modules resolved through the injected require (the loader module
 * table) and everything else inlined.
 *
 * CSS Modules are handled by an esbuild onLoad plugin: each `.module.css` is
 * rewritten to a JS module that (1) injects the stylesheet text into a
 * <style data-plugin="dsh-mcp"> tag and (2) default-exports an identity class
 * map (class name -> class name).
 *
 * The identity map means **the stylesheet text is global**: it lands in the
 * host page's <head> and every selector in it can match host DOM. So every
 * rule must be a chain of class selectors, never a bare tag, `*`, or a
 * host-wide pseudo-class like `:root`. Issue #14 is exactly that failure: a
 * bare `button {}` rule restyled every button of the DSH shell and pushed the
 * composer icons off-center. Control styling therefore lives in class form —
 * the shared classes in `src/client/controls.module.css` are defined there
 * once and every component imports that module for the class *names*.
 * `test/client-style-scope.test.mjs` enforces the invariant on the sources and
 * on this build's output.
 *
 * esbuild is a development dependency of this package, so a normal
 * `npm install` followed by `npm run build` needs no DSH source checkout.
 * A DSH checkout remains a fallback for existing contributor setups; set
 * DSH_SOURCE to its root when it is not at a known default.
 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { existsSync, readFileSync, readdirSync } from 'node:fs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Optional DSH source checkout root; override with $DSH_SOURCE when not a default. */
function resolveCheckout() {
	if (process.env.DSH_SOURCE && existsSync(process.env.DSH_SOURCE)) return process.env.DSH_SOURCE
	const defaults = [
		join(homedir(), '.dsh/source/current'),
	]
	for (const candidate of defaults) {
		if (existsSync(candidate)) return candidate
	}
	return undefined
}

/** Loader entry name — must equal the patch row `name` EXACTLY. */
const MANIFEST = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const PLUGIN_ID = MANIFEST.name

/** Platform module table (must stay aligned with packages/client/web/src/platform.ts + the runtime exemption). */
const EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
]

/** Locate the esbuild package inside a pnpm checkout (store or hoisted). */
function resolveEsbuild(checkout) {
  const store = join(checkout, 'node_modules/.pnpm')
  if (existsSync(store)) {
    const entries = readdirSync(store).filter((name) => name.startsWith('esbuild@')).sort()
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const candidate = join(store, entries[i], 'node_modules/esbuild/package.json')
      if (existsSync(candidate)) return candidate
    }
  }
  const hoisted = join(checkout, 'node_modules/esbuild/package.json')
  if (existsSync(hoisted)) return hoisted
	throw new Error(`esbuild not found under ${checkout} (set DSH_SOURCE to the DSH checkout root)`)
}

/** Load esbuild from this package's dev dependencies, falling back to a DSH checkout. */
function loadEsbuild() {
	const localRequire = createRequire(import.meta.url)
	try {
		return localRequire('esbuild')
	} catch {
		const checkout = resolveCheckout()
		if (checkout !== undefined) return createRequire(resolveEsbuild(checkout))('esbuild')
		throw new Error('esbuild not found: run `npm install` (or set DSH_SOURCE to a DSH checkout root)')
	}
}

const esbuild = loadEsbuild()

/**
 * Per-module class map + the stylesheet text, as a JS module.
 *
 * Every sheet is injected into the host page globally, so a plain identity map
 * is not just unsound, it silently breaks layouts: `.row` in one module and
 * `.row` in another resolve to the same selector and the later sheet wins. That
 * is how the process-env editor — a 4-column grid — ended up rendering as
 * stacked bordered boxes (it inherited the server card's `.row`).
 *
 * Each module therefore namespaces its classes `<Module>__<class>` in both the
 * stylesheet text and the exported map. The names are read from the selectors
 * only (comments are stripped first): a rule's explanatory comment may name a
 * class this file does not define, and the map must not grow dead keys.
 */
function cssModuleLoader() {
  return {
    name: 'dsh-mcp-css-modules',
    setup(build) {
      build.onLoad({ filter: /\.module\.css$/ }, (args) => {
        // Preserve one bundle regardless of the checkout's line-ending policy:
        // Windows CRLF would otherwise be embedded verbatim in the injected CSS.
        const css = readFileSync(args.path, 'utf8').replace(/\r\n?/g, '\n')
        const selectorText = css.replace(/\/\*[\s\S]*?\*\//g, '')
        const classes = [...new Set(
          [...selectorText.matchAll(/\.([A-Za-z_][A-Za-z0-9_-]*)/g)].map((match) => match[1]),
        )]
        const moduleName = (args.path.split(/[/\\]/).pop() ?? 'module')
          .replace(/\.module\.css$/, '')
          .replace(/[^A-Za-z0-9_]/g, '_')
        const scoped = (name) => `${moduleName}__${name}`
        const map = Object.fromEntries(classes.map((name) => [name, scoped(name)]))
        // Rewrite the selectors too; a class that a rule references but this
        // file does not define is left alone (it belongs to another sheet).
        const scopedCss = css.replace(/\.([A-Za-z_][A-Za-z0-9_-]*)/g, (match, name) => (
          classes.includes(name) ? `.${scoped(name)}` : match
        ))
        // Windows hands the CSS module loader backslash-separated paths.
        // Splitting only on '/' keeps the whole `C:\Users\...` prefix inside
        // `data-file`, and the runtime lookup below then builds
        // `style[data-plugin="dsh-mcp"][data-file="C:\Users\..."]` — an
        // invalid selector, so querySelector throws and the client bundle
        // never loads (the Web shell fails to boot).
        const file = args.path.split(/[/\\]/).pop()
        const contents = [
          `(function () {`,
          `  if (typeof document !== 'undefined') {`,
          `    const existing = document.querySelector('style[data-plugin="${PLUGIN_ID}"][data-file="${file}"]');`,
          `    if (!existing) {`,
          `      const style = document.createElement('style');`,
          `      style.setAttribute('data-plugin', '${PLUGIN_ID}');`,
          `      style.setAttribute('data-file', '${file}');`,
          `      style.textContent = ${JSON.stringify(scopedCss)};`,
          `      document.head.appendChild(style);`,
          `    }`,
          `  }`,
          `})();`,
          `export default ${JSON.stringify(map)};`,
        ].join('\n')
        return { contents, loader: 'js' }
      })
    },
  }
}

const banner = [
  `window.__ModuleLoader__.load({ id: ${JSON.stringify(PLUGIN_ID)}, factory: (require) => {`,
  'var module = { exports: {} }; var exports = module.exports;',
].join('\n')
const footer = 'return module.exports; } });'

await esbuild.build({
  entryPoints: [join(ROOT, 'src/client/index.ts')],
  outfile: join(ROOT, 'lib/client.js'),
  // Keep the bundle's generated module comments stable regardless of the
  // caller's cwd or whether node_modules links to a pnpm store elsewhere.
  absWorkingDir: ROOT,
  preserveSymlinks: true,
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  // Components import only named react hooks (React 17+ style); the classic
  // 'transform' mode emits bare `React.createElement` with no React binding in
  // scope, which crashed the settings section with "React is not defined".
  // 'automatic' emits jsx-runtime calls (`react/jsx-runtime` is already an
  // external platform module), so no default React import is required.
  jsx: 'automatic',
  external: EXTERNALS,
  // Package dependencies (zod is inlined) resolve from this checkout first.
  // Keep the DSH profiles fallback for contributors without local installs.
  nodePaths: [join(homedir(), '.dsh/profiles/node_modules')],
  plugins: [cssModuleLoader()],
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  banner: { js: banner },
  footer: { js: footer },
})

console.log('lib/client.js built')
