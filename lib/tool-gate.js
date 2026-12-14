const gate = {// Registration gate shared by every mcp-client instance and the manager.
//
// `full` registers every discovered tool (the historical behaviour). `search`
// registers only pinned tools and the hot set, so a discovered-but-unasked tool
// never reaches the model's tool list — which is what the mode name promises and
// what clearing the hot set is supposed to achieve.
//
// This lives in its own module (no host imports) so the behaviour can be unit
// tested without standing up DSH, and so both entry files share one instance.

	mode: "full",
	hot: /* @__PURE__ */ new Set(),
	pinned: /* @__PURE__ */ new Set(),
	servers: /* @__PURE__ */ new Map(),
	/** Whether a public name should be registered right now. */
	wanted(name) {
		return this.mode === "full" || this.pinned.has(name) || this.hot.has(name);
	},
	/** Bring one server's registrations in line with the gate. */
	sync(serverName) {
		const entry = this.servers.get(serverName);
		if (entry === void 0) return;
		for (const [name, dispose] of [...entry.disposers]) {
			if (entry.defs.has(name) && this.wanted(name)) continue;
			try {
				dispose();
			} catch {}
			entry.disposers.delete(name);
		}
		for (const [name, definition] of entry.defs) {
			if (entry.disposers.has(name) || !this.wanted(name)) continue;
			try {
				entry.disposers.set(name, entry.ctx.tools.register(definition));
			} catch (error) {
				entry.ctx.logger.warn(`mcp-client(${serverName}): tool registration skipped: ${String(error)}`);
			}
		}
	},
	syncAll() {
		for (const name of this.servers.keys()) this.sync(name);
	},
	/**
	* Replace the discovered definitions for a server and re-register what the
	* gate admits.
	* @param serverName - server namespace.
	* @param ctx - context that owns the registrations.
	* @param defs - public name to definition.
	* @param keep - names whose existing registration stays valid.
	* @returns the live disposer map for this server.
	*/
	attach(serverName, ctx, defs, keep) {
		let entry = this.servers.get(serverName);
		if (entry === void 0) {
			entry = { ctx, defs: /* @__PURE__ */ new Map(), disposers: /* @__PURE__ */ new Map() };
			this.servers.set(serverName, entry);
		}
		entry.ctx = ctx;
		for (const [name, dispose] of [...entry.disposers]) {
			if (defs.has(name) && keep.has(name)) continue;
			try {
				dispose();
			} catch {}
			entry.disposers.delete(name);
		}
		entry.defs = defs;
		this.sync(serverName);
		return entry.disposers;
	},
	detach(serverName) {
		const entry = this.servers.get(serverName);
		if (entry === void 0) return;
		for (const dispose of entry.disposers.values()) {
			try {
				dispose();
			} catch {}
		}
		entry.disposers.clear();
		this.servers.delete(serverName);
	},
	setMode(mode) {
		if (mode !== "search" && mode !== "full") return;
		this.mode = mode;
		this.syncAll();
	},
	heat(names) {
		for (const name of names) this.hot.add(name);
		this.syncAll();
	},
	pin(names) {
		for (const name of names) this.pinned.add(name);
		this.syncAll();
	},
	unpin(names) {
		for (const name of names) this.pinned.delete(name);
		this.syncAll();
	},
	clear() {
		const cleared = this.hot.size;
		this.hot.clear();
		this.syncAll();
		return cleared;
	},
	/** Discovered tool count per server, regardless of registration. */
	discovered(serverName) {
		return this.servers.get(serverName)?.defs.size ?? 0;
	},
	/** Public names discovered for one server, registered or not. */
	discoveredNames(serverName) {
		return [...(this.servers.get(serverName)?.defs.keys() ?? [])];
	},
	/** Whether a public name currently holds a registration. */
	isRegistered(name) {
		for (const entry of this.servers.values()) if (entry.disposers.has(name)) return true;
		return false;
	},
	/** Total discovered tools across servers. */
	discoveredTotal() {
		let total = 0;
		for (const entry of this.servers.values()) total += entry.defs.size;
		return total;
	},
	/** Public names currently registered. */
	injected() {
		const names = [];
		for (const entry of this.servers.values()) names.push(...entry.disposers.keys());
		return names;
	}
};
/** Manager-facing handle on the shared registration gate. */
export function toolGate() {
	return gate;
}