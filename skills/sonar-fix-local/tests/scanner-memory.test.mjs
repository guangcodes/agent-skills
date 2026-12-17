import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { monitorScannerMemory } from "../scripts/scanner-memory.mjs";

function startMonitor(t, docker) {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), "sonar-memory-"));
  const controller = new AbortController();
  const monitor = monitorScannerMemory(run, {
    docker, signal: controller.signal, memoryLimitMiB: 4096, nodeHeapMiB: 2560, javaHeapMiB: 512,
  });
  t.after(async () => {
    await monitor.finish();
    fs.rmSync(run, { recursive: true, force: true });
  });
  return {
    controller,
    report: () => JSON.parse(fs.readFileSync(path.join(run, "scanner-memory.json"), "utf8")),
  };
}

for (const transientFailure of ["ps", "exec"]) {
  test(`Scanner 首次 docker ${transientFailure} 临时失败后仍采集内核高水位`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const id = "b".repeat(64);
    const calls = [];
    let failedOnce = false;
    const monitor = startMonitor(t, async ([command, container]) => {
      calls.push([command, container]);
      if (command === transientFailure && !failedOnce) {
        failedOnce = true;
        throw Error("temporary Docker error");
      }
      if (command === "ps") return id;
      if (command === "exec" && container === id) return "10485760 1\n";
      return "";
    });
    await setImmediate();
    assert.equal(monitor.report().samples, 0);
    t.mock.timers.tick(2000);
    await setImmediate();
    assert.equal(monitor.report().peakBytes, 10485760);
    assert.equal(monitor.report().oomKillCount, 1);
    assert.equal(calls.filter(([cmd]) => cmd === transientFailure).length, 2);
    if (transientFailure === "exec") assert.equal(calls.filter(([cmd]) => cmd === "ps").length, 1);
  });
}

test("Scanner 取消扫描时立即终止指标采集的错误重试", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let lookups = 0;
  const monitor = startMonitor(t, async ([command]) => {
    if (command === "events") return "";
    lookups++;
    throw Error("temporary Docker error");
  });
  await setImmediate();
  t.mock.timers.tick(2000);
  await setImmediate();
  assert.equal(lookups, 2);
  monitor.controller.abort();
  t.mock.timers.tick(10000);
  await setImmediate();
  assert.equal(lookups, 2);
  assert.equal(monitor.report().peakBytes, null);
});
