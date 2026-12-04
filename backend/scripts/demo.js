import assert from "node:assert/strict";
import * as DemoData from "../src/modules/DemoData.js";
import * as EvidenceRepository from "../src/modules/EvidenceRepository.js";
import * as MedicationResolver from "../src/modules/MedicationResolver.js";
import * as InteractionService from "../src/modules/InteractionService.js";
import * as TimingEngine from "../src/modules/TimingEngine.js";
import * as SchedulePlanner from "../src/modules/SchedulePlanner.js";
import * as ConflictDetector from "../src/modules/ConflictDetector.js";

const live = process.argv.includes("--live");
const originalFetch = globalThis.fetch;
if (!live) {
  // Exercise the original resolver's offline path without creating synthetic identities.
  globalThis.fetch = async () => { throw new Error("Offline demo"); };
}
const resolved = [];
try {
  for (const entry of DemoData.demoMedications) {
    resolved.push(await MedicationResolver.resolve(entry));
  }
} finally {
  globalThis.fetch = originalFetch;
}

const evidence = resolved.map(med => ({
  name: med.raw, record: EvidenceRepository.lookup(med.normalized)
}));
const safety = InteractionService.screen(resolved);
const timing = resolved.map(med => TimingEngine.classify(med));
const { demoSleepStart, demoSleepEnd } = DemoData;
const events = SchedulePlanner.build(resolved, timing, demoSleepStart, demoSleepEnd);
const conflicts = ConflictDetector.detect(events, demoSleepStart, demoSleepEnd);

console.log(JSON.stringify({
  mode: live ? "Live RxNorm lookup" : "Simulated RxNorm network outage",
  MedicationResolver: resolved,
  EvidenceRepository: evidence,
  InteractionService: safety,
  TimingEngine: timing,
  SchedulePlanner: events,
  ConflictDetector: conflicts
}, null, 2));

assert.equal(resolved.length, 4);
assert.equal(timing.length, 4);
assert.ok(timing.every(result => result.state === "prescribed"));
assert.equal(events.length, 4);
assert.deepEqual(conflicts, []);
if (!live) {
  assert.ok(resolved.every(med => med.identityStatus === "unavailable"));
  assert.deepEqual(safety.findings.map(finding => finding.id), ["warfarin-aspirin"]);
  assert.deepEqual(evidence.map(item => item.record?.sourceRef ?? null),
    [null, null, "Demo evidence record — statin timing", null]);
  assert.deepEqual(events.map(event => event.hour), [20, 20, null, null]);
}
