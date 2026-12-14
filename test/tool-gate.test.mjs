import test from "node:test";
import assert from "node:assert/strict";
import { toolGate } from "../lib/tool-gate.js";

function fakeCtx() {
  const live = new Map();
  return {
    live,
    tools: {
      register(definition) {
        live.set(definition.name, definition);
        return () => live.delete(definition.name);
      },
      get(name) {
        return live.get(name);
      },
    },
    logger: { warn() {}, error() {} },
  };
}

function reset(gate) {
  gate.clear();
  gate.unpin([...gate.pinned]);
  for (const name of [...gate.servers.keys()]) gate.detach(name);
}

const defs = () =>
  new Map([
    ["mcp__srv__alpha", { name: "mcp__srv__alpha" }],
    ["mcp__srv__beta", { name: "mcp__srv__beta" }],
  ]);

test("search mode registers nothing until a tool is heated", () => {
  const gate = toolGate();
  reset(gate);
  const ctx = fakeCtx();
  gate.setMode("search");
  gate.attach("srv", ctx, defs(), new Set());
  assert.equal(ctx.live.size, 0, "a discovered tool must not reach the model unasked");

  gate.heat(["mcp__srv__alpha"]);
  assert.equal(ctx.live.size, 1);
  assert.ok(ctx.live.has("mcp__srv__alpha"));

  gate.clear();
  assert.equal(ctx.live.size, 0, "clearing the hot set unregisters what it admitted");
  reset(gate);
});

test("full mode registers every discovered tool", () => {
  const gate = toolGate();
  reset(gate);
  const ctx = fakeCtx();
  gate.setMode("full");
  gate.attach("srv", ctx, defs(), new Set());
  assert.equal(ctx.live.size, 2);
  reset(gate);
});

test("pinned tools survive a clear, hot ones do not", () => {
  const gate = toolGate();
  reset(gate);
  const ctx = fakeCtx();
  gate.setMode("search");
  gate.pin(["mcp__srv__beta"]);
  gate.attach("srv", ctx, defs(), new Set());
  gate.heat(["mcp__srv__alpha"]);
  assert.equal(ctx.live.size, 2);

  gate.clear();
  assert.equal(ctx.live.size, 1);
  assert.ok(ctx.live.has("mcp__srv__beta"), "a pinned tool stays resident");
  reset(gate);
});

test("detach unregisters the server's remaining tools", () => {
  const gate = toolGate();
  reset(gate);
  const ctx = fakeCtx();
  gate.setMode("full");
  gate.attach("srv", ctx, defs(), new Set());
  gate.detach("srv");
  assert.equal(ctx.live.size, 0);
  assert.equal(gate.discovered("srv"), 0);
  reset(gate);
});

test("switching back to full registers everything again", () => {
  const gate = toolGate();
  reset(gate);
  const ctx = fakeCtx();
  gate.setMode("search");
  gate.attach("srv", ctx, defs(), new Set());
  assert.equal(ctx.live.size, 0);
  gate.setMode("full");
  assert.equal(ctx.live.size, 2);
  reset(gate);
});
