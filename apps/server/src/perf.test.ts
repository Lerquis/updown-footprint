import { test } from "node:test";
import assert from "node:assert/strict";
import { PerfMonitor } from "./perf.js";

test("PerfMonitor.timed: devuelve el resultado y solo anota lo que supera slowMs", () => {
  const p = new PerfMonitor(5);
  assert.equal(
    p.timed("rapido", () => 42),
    42,
  );
  assert.equal(p.report().slow.length, 0);
  p.timed("lento", () => {
    const t = performance.now();
    while (performance.now() - t < 10);
  });
  const slow = p.report().slow;
  assert.equal(slow.length, 1);
  assert.equal(slow[0]!.name, "lento");
  assert.ok(slow[0]!.ms >= 10);
});

test("PerfMonitor.timed: anota tambien si la funcion lanza", () => {
  const p = new PerfMonitor(0);
  assert.throws(() => p.timed("falla", () => {
    throw new Error("x");
  }));
  assert.equal(p.report().slow[0]!.name, "falla");
});

test("PerfMonitor.recordStep: cuenta pasos tarde y recuperados por motor, ignora los puntuales", () => {
  const p = new PerfMonitor(50, 250);
  p.recordStep("btc:a", 10, false);
  assert.deepEqual(p.report().steps, {});
  p.recordStep("btc:a", 300, false);
  p.recordStep("btc:a", 1200, true);
  p.recordStep("btc:a", 20, true);
  const s = p.report().steps["btc:a"]!;
  assert.equal(s.late, 2);
  assert.equal(s.catchUp, 2);
  assert.equal(s.maxMs, 1200);
  assert.equal(s.last!.ms, 20);
});
