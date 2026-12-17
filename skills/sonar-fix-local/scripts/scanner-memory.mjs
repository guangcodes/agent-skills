import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { waitWithSignal } from "./process.mjs";

// Only read the root counters when this process is in its own v2 cgroup.
// Shell builtins avoid launching readers inside an already memory-starved scan.
const readCounters = String.raw`
IFS= read -r group < /proc/self/cgroup && [ "$group" = "0::/" ] || exit 0
peak=-
kills=-
if [ -r /sys/fs/cgroup/memory.peak ]; then
  IFS= read -r peak < /sys/fs/cgroup/memory.peak || peak=-
fi
if [ -r /sys/fs/cgroup/memory.events ]; then
  while read -r key count; do
    if [ "$key" = oom_kill ]; then kills=$count; break; fi
  done < /sys/fs/cgroup/memory.events
fi
printf '%s %s\n' "$peak" "$kills"
`;

function counter(text) {
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

export function monitorScannerMemory(run, { docker, signal, memoryLimitMiB, nodeHeapMiB, javaHeapMiB }) {
  const scanId = randomUUID();
  const label = `sonar-fix-local.scan=${scanId}`;
  const startedAt = new Date().toISOString();
  const report = {
    scanId, startedAt, finishedAt: null, memoryLimitMiB, nodeHeapMiB, javaHeapMiB,
    peakSource: null, peakBytes: null, samples: 0, lastSampleAt: null,
    oomKillCount: null, dockerOomEvent: null,
  };
  const filename = path.join(run, "scanner-memory.json");
  const temporary = `${filename}.${scanId}.tmp`;
  let warned = false;
  function persist() {
    try {
      fs.writeFileSync(temporary, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(temporary, filename);
    } catch {
      if (!warned) console.warn("无法写入本次 scanner-memory.json；内存观测可能不完整");
      warned = true;
      try { fs.rmSync(temporary, { force: true }); } catch { /* best effort */ }
    }
  }

  const stop = new AbortController();
  const observing = AbortSignal.any([signal, stop.signal]);
  async function observe(args) {
    for (;;) {
      try {
        return await docker(args, AbortSignal.any([observing, AbortSignal.timeout(2000)]));
      } catch {
        // A busy daemon can time out exactly when the scan approaches its
        // limit. Keep the same target and let scan completion cancel retries.
        await waitWithSignal(2000, observing);
      }
    }
  }
  async function sample() {
    let container = "";
    let retryMs = 250;
    while (!container) {
      const ids = await observe([
        "ps", "--no-trunc", "--filter", `label=${label}`, "--format", "{{.ID}}",
      ]);
      container = ids.trim();
      if (!container) {
        await waitWithSignal(retryMs, observing);
        retryMs = Math.min(retryMs * 2, 2000);
      }
    }
    // A unique label and full immutable ID prevent sampling a replacement
    // or an unrelated container that happens to have the same name.
    if (!/^[a-f0-9]{64}$/.test(container)) return;
    while (!observing.aborted) {
      const output = await observe(["exec", container, "sh", "-c", readCounters]);
      const match = /^(\d+|-) (\d+|-)$/.exec(output.trim());
      if (!match) return;
      const peak = counter(match[1]);
      const kills = counter(match[2]);
      if (peak === null && kills === null) return;
      if (peak !== null) {
        report.peakSource = "cgroup-v2-memory.peak";
        report.peakBytes = Math.max(report.peakBytes ?? 0, peak);
      }
      if (kills !== null) report.oomKillCount = Math.max(report.oomKillCount ?? 0, kills);
      report.samples++;
      report.lastSampleAt = new Date().toISOString();
      persist();
      // The kernel retains the high-water mark between reads.
      await waitWithSignal(5000, observing);
    }
  }
  persist();
  const sampling = sample().catch(() => { /* unavailable, exited or cancelled */ });
  return {
    label,
    async finish() {
      stop.abort();
      await sampling;
      const until = new Date().toISOString();
      try {
        // The ephemeral container may already be gone, or its Node child may
        // have been killed while the JVM exited with an ordinary error code.
        const output = await docker([
          "events", "--since", startedAt, "--until", until, "--filter", "type=container",
          "--filter", `label=${label}`, "--filter", "event=start", "--filter", "event=oom",
          "--filter", "event=die", "--format", "{{.Action}}",
        ], AbortSignal.timeout(2000));
        const events = output.trim().split(/\r?\n/);
        if (events.includes("oom")) report.dockerOomEvent = true;
        else if (events.length === 2 && events[0] === "start" && events[1] === "die")
          report.dockerOomEvent = false;
      } catch { /* Missing daemon history or a timeout keeps the evidence unknown. */ }
      report.finishedAt = new Date().toISOString();
      persist();
    },
  };
}
