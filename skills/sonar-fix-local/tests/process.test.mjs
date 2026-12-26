import test from "node:test";
import assert from "node:assert/strict";
import { runChild } from "../scripts/process.mjs";

test("子进程超时后升级 SIGKILL 并结束等待", { timeout: 5000 }, async () => {
  const began = Date.now();
  await assert.rejects(runChild(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], {
    timeoutMs: 300, graceMs: 100,
  }), /超时/);
  assert.ok(Date.now() - began < 3000);
});

test("已取消的命令不启动子进程", async () => {
  const controller = new AbortController();
  controller.abort(Error("cancelled-before-spawn"));
  await assert.rejects(runChild("nonexistent-command", [], { signal: controller.signal }), /cancelled-before-spawn/);
});

test("子进程输出完整保留且启动失败不会挂起", async () => {
  const output = "x".repeat(100000);
  const result = await runChild(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(output)});process.stderr.write('error-log')`]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, output);
  assert.equal(result.stderr, "error-log");
  await assert.rejects(runChild("/nonexistent-sonar-test-command", []), /ENOENT/);
});

test("扫描日志写入失败会终止命令并返回原错误", { timeout: 5000 }, async () => {
  await assert.rejects(runChild(process.execPath, ["-e", "console.error('log');setInterval(()=>{},1000)"], {
    onOutput() { throw Error("write failed"); }, graceMs: 100, timeoutMs: 3000,
  }), /write failed/);
});

test("扫描日志按通道组装分片，保留没有换行的末行", async () => {
  const lines = [];
  await runChild(process.execPath, ["-e", [
    "process.stderr.write('ER')",
    "setTimeout(() => console.log('INFO EXECUTION SUCCESS'), 20)",
    "setTimeout(() => process.stderr.write('ROR bridge'), 40)",
  ].join(";")], { onOutput: line => lines.push(line) });
  assert.deepEqual(lines.sort(), ["ERROR bridge\n", "INFO EXECUTION SUCCESS\n"]);
});
