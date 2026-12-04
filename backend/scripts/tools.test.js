import assert from "node:assert/strict";
import test from "node:test";
import { tools } from "../src/tools/schemas.js";
import { createToolSession } from "../src/tools/session.js";

// Demo aliases avoid network access without changing the resolver.
test("the seven schemas dispatch to composable handlers and cite their results", async () => {
  const session = createToolSession();
  const call = session.execute;
  assert.deepEqual(tools.map(t => t.name).sort(), [
    "ask_user", "build_schedule", "detect_conflicts", "get_timing_guidance",
    "lookup_evidence", "resolve_medication", "screen_interactions"
  ]);
  const a = await call("resolve_medication", { name: "Coumadin", dose: "demo form", instructions: "23:00" });
  const b = await call("resolve_medication", { name: "acetylsalicylic acid", instructions: "09:00" });
  assert.equal(a.status, "ok");
  assert.equal(a.result.entry.form, "demo form");
  assert.match(a.sourceRef, /aliasMap/);
  const resolved_meds = [a.med, b.med];
  const pairs = await call("screen_interactions", { resolved_meds });
  assert.equal(pairs.status, "ok");
  assert.deepEqual(pairs.findings.map(f => f.sourceRef), ["Demo entry warfarin-aspirin"]);
  const guidance = await Promise.all(resolved_meds.map(med => call("get_timing_guidance", { med })));
  assert.equal(guidance[0].sourceRef, a.med + ".entry.instructions");
  const sleep = { sleep_start: 22, sleep_end: 7 };
  const built = await call("build_schedule", { meds: resolved_meds, timing: guidance.map(g => g.timing), ...sleep });
  assert.equal(built.status, "ok");
  assert.deepEqual(built.events.map(e => e.med), [b.med, a.med]);
  assert.equal(built.events[0].timingSourceRef, guidance[1].sourceRef);
  const checked = await call("detect_conflicts", { events: built.events.map(e => e.event), ...sleep });
  assert.equal(checked.conflicts.length, 1);
  assert.match(checked.conflicts[0].sourceRef, /sleep window/);
  const evidence = await call("lookup_evidence", { drug: "Lipitor", topic: "timing" });
  assert.equal(evidence.records[0].sourceRef, "Demo evidence record — statin timing");
  const pairEvidence = await call("lookup_evidence", { drug: "Coumadin", topic: "interactions" });
  assert.equal(pairEvidence.records[0].sourceRef, pairs.findings[0].sourceRef);
  const paused = await call("ask_user", { question: "Which name appears on the label?" });
  assert.deepEqual(paused, { status: "awaiting_user", pending_question: "Which name appears on the label?" });
  assert.deepEqual(await call("lookup_evidence", { drug: "Lipitor", topic: "timing" }), paused);
  session.resume();
  assert.deepEqual(await call("lookup_evidence", { drug: "Lipitor", topic: "timing" }), evidence);
});

test("missing evidence stays explicit throughout a partial review", async () => {
  const call = createToolSession().execute;
  const med = await call("resolve_medication", { name: "Glucophage" });
  const g = await call("get_timing_guidance", { med: med.med });
  assert.equal(g.status, "insufficient_evidence");
  const sleep = { sleep_start: 23, sleep_end: 7 };
  const schedule = await call("build_schedule", { meds: [med.med], timing: [g.timing], ...sleep });
  assert.equal(schedule.status, "insufficient_evidence");
  assert.equal(schedule.events[0].result.hour, null);
  const conflicts = await call("detect_conflicts", { events: [schedule.events[0].event], ...sleep });
  assert.equal(conflicts.status, "insufficient_evidence");
  assert.deepEqual(conflicts.conflicts, []);
  const statin = await call("resolve_medication", { name: "Lipitor" });
  const found = await call("get_timing_guidance", { med: statin.med });
  assert.equal(found.sourceRef, "Demo evidence record — statin timing");
  assert.equal((await call("build_schedule", { meds: [med.med], timing: [found.timing], ...sleep })).status, "insufficient_evidence");
  const screen = await call("screen_interactions", { resolved_meds: [med.med, statin.med] });
  assert.equal(screen.status, "insufficient_evidence");
  assert.deepEqual(screen.uncoveredPairs, [[med.med, statin.med]]);
  for (const [drug, topic] of [["unlisted", "timing"], ["ator", "timing"], ["Lipitor", "dose"]]) {
    assert.equal((await call("lookup_evidence", { drug, topic })).status, "insufficient_evidence");
  }
});

test("unresolved names remain provisional; fabricated results and foreign IDs are rejected", async t => {
  t.mock.method(globalThis, "fetch", async () => ({ ok: true, json: async () => ({ idGroup: {} }) }));
  const session = createToolSession();
  const unresolved = await session.execute("resolve_medication", { name: "war" });
  const aspirin = await session.execute("resolve_medication", { name: "acetylsalicylic acid" });
  assert.equal(unresolved.status, "insufficient_evidence");
  const result = await session.execute("screen_interactions", { resolved_meds: [unresolved.med, aspirin.med] });
  assert.equal(result.status, "insufficient_evidence");
  assert.equal(result.findings[0].status, "insufficient_evidence");
  const call = createToolSession().execute;
  assert.equal((await call("get_timing_guidance", { med: aspirin.med })).status, "insufficient_evidence");
  assert.equal((await call("get_timing_guidance", { med: aspirin.result })).status, "invalid_request");
  assert.equal((await call("resolve_medication", {})).status, "insufficient_evidence");
  assert.equal((await call("detect_conflicts", { events: [], sleep_start: -2, sleep_end: 4 })).status, "invalid_request");
});
