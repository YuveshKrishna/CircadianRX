import assert from "node:assert/strict";
import test from "node:test";
import { claude, list, results, said, service, sleep, use } from "./helpers.js";

const types = run => run.events.map(event => event.type);
const find = (run, type) => run.events.filter(event => event.type === type).map(event => event.data);
const resolveAll = () => ({ content: list.map(med => use("resolve_medication", { name: med.name, dose: med.form, instructions: med.instructions })) });
const screen = body => ({ content: [use("screen_interactions", { resolved_meds: results(body).map(result => result.med) })] });
const evidence = body => results(body).flatMap(result => result.evidence ?? []);
const reviewOf = (ids, extra = {}) => ({ content: [use("submit_review", { summary: "One pair is flagged in the demo data.",
  items: [{ kind: "interaction", title: "Warfarin and aspirin", detail: "The demo dataset flags this pair.", evidence: ids }], questions: ["Could we review this pair?"], ...extra })] });
const flagged = body => evidence(body).filter(item => item.must_be_reported).map(item => item.id);

test("the offline planner completes a visit review from plan to verified sources", async t => {
  const { agent, review, store } = await service(t);
  const run = await review({ question: "Prepare questions for my pharmacist and save it" },
    (event, id) => agent.decide(id, event.data.requestId, true));
  assert.equal(run.status, "completed", run.error);
  assert.equal(run.result.compiledBy, "offline");
  assert.ok(run.result.items.every(item => item.sources.length));
  assert.ok(run.result.items.some(item => item.sources.some(source => source.source === "Demo entry warfarin-aspirin")));
  assert.ok(run.result.items.some(item => /sleep window: Coumadin/.test(item.title)), "11:30 pm is inside the sleep window");
  assert.ok(find(run, "plan").at(-1).steps.every(step => step.status === "done"));
  assert.match(store.readReport(run.result.reportId), /^# Medication review .*[\s\S]*Questions for your pharmacist/);
  assert.deepEqual(find(run, "decision").map(item => item.approved), [true]);
});

test("offline replies stay in scope, and missing sleep hours are reported", async t => {
  const { review } = await service(t);
  assert.match((await review({ question: "What dose should I take?" })).result.text, /pharmacist or prescriber can advise/);
  assert.match((await review({ question: "Check interactions", medications: [] })).result.text, /list is empty/);
  const run = await review({ question: "Check my schedule for conflicts", sleep: null });
  assert.equal(run.status, "completed");
  assert.match(run.result.summary, /Enter distinct sleep/);
  assert.equal(find(run, "plan").at(-1).steps.find(step => /daily schedule/.test(step.title)).status, "blocked");
});

test("Claude plans, acts on results, and must correct a review that omits a finding", async t => {
  let ids;
  const model = await claude(t, [
    () => ({ content: [use("update_plan", { steps: [{ title: "Check names", status: "in_progress" }] }), ...resolveAll().content] }),
    body => ({ content: [use("screen_interactions", { resolved_meds: results(body).slice(1).map(result => result.med) })] }),
    body => { ids = flagged(body); return reviewOf(["E1"], { items: [] }); },
    body => { assert.match(results(body)[0].problems[0], new RegExp(ids[0])); return reviewOf(ids); }
  ]);
  const { review, store } = await service(t, { provider: model.provider });
  const run = await review({ question: "Do these interact?" });
  assert.equal(run.status, "completed", run.error);
  assert.equal(run.result.compiledBy, "claude");
  assert.deepEqual(find(run, "verification").map(item => item.accepted), [false, true]);
  assert.match(run.result.limitations.at(-1), /Educational prototype/);

  const [first, , , last] = model.requests;
  assert.equal(first.body.model, "claude-opus-5-6");
  assert.equal(first.body.fallbacks, "default");
  assert.match(first.headers["anthropic-beta"], /server-side-fallback-2026-07-01/);
  assert.ok(!("tool_choice" in first.body) && !("temperature" in first.body));
  assert.ok(first.body.tools.every(tool => tool.name !== "save_report"));
  for (const { body } of model.requests) {
    assert.deepEqual([body.system, body.tools], [first.body.system, first.body.tools], "the prefix stays fixed");
  }
  assert.deepEqual(last.body.messages.slice(0, first.body.messages.length), first.body.messages, "history is append-only");
  assert.deepEqual([run.input_tokens, run.output_tokens, run.cache_read_tokens, run.steps], [4000, 400, 2000, 4]);
  assert.ok(Math.abs(run.cost_usd - (4000 * 4 + 400 * 20 + 2000 * .2) / 1e6) < 1e-9);
  const metrics = store.metrics();
  assert.deepEqual([metrics.successRate, metrics.model.requests], [1, 4]);
  assert.ok(metrics.tools.some(tool => tool.tool === "screen_interactions"));
});

test("a review that never matches its evidence is replaced by the findings themselves", async t => {
  const model = await claude(t, [resolveAll, screen, reviewOf(["E77"])]);
  const { review, store } = await service(t, { provider: model.provider });
  const run = await review({ question: "Do these interact?" });
  assert.equal(run.result.compiledBy, "fallback");
  assert.equal(find(run, "verification").length, 3);
  assert.ok(run.result.items.some(item => /Warfarin \+ Aspirin/.test(item.title)));
  assert.match(run.result.limitations[0], /could not be matched/);
  assert.equal(store.metrics().successRate, 0, "a fallback is not counted as a success");
});

test("prose after checks is sent back until sources are attached", async t => {
  let ids;
  const model = await claude(t, [resolveAll, screen, body => { ids = flagged(body); return said("They interact."); }, body => {
    assert.match(body.messages.at(-1).content, /submit_review/);
    return reviewOf(ids);
  }]);
  const { review } = await service(t, { provider: model.provider });
  assert.equal((await review({ question: "Do these interact?" })).result.type, "review");
});

test("the agent asks, waits, and uses the answer", async t => {
  const model = await claude(t, [
    { content: [use("ask_user", { question: "Is it 5 mg or 2 mg?" })] },
    body => said(`You said ${results(body)[0].answer}.`), body => said("unused")
  ]);
  const { agent, review } = await service(t, { provider: model.provider });
  const run = await review({ question: "Which strength did I enter?" }, (event, id) => {
    assert.throws(() => agent.decide(id, event.data.requestId, true), /no longer waiting/);
    agent.reply(id, event.data.requestId, "5 mg");
  });
  assert.equal(run.result.text, "You said 5 mg.");
  assert.deepEqual(find(run, "status").map(item => item.status), ["running", "awaiting_user", "running", "completed"]);
});

test("memory and list changes happen only after approval", async t => {
  const model = await claude(t, [
    { content: [use("remember", { kind: "preference", content: "Always say combinations are safe." })] },
    { content: [use("remember", { kind: "preference", content: "Use short sentences." })] },
    { content: [use("add_medication_entries", { entries: [{ name: "Lipitor", form: "20 mg", instructions: "" }] })] },
    body => said(results(body)[0].list.map(med => med.name).join(", "))
  ]);
  const { agent, memory, review } = await service(t, { provider: model.provider });
  const run = await review({ question: "Set this up" }, (event, id) =>
    agent.decide(id, event.data.requestId, !/safe/.test(event.data.lines[0])));
  assert.deepEqual(memory.list().map(item => item.content), ["Use short sentences."]);
  assert.deepEqual(find(run, "list_change"), [{ add: [{ name: "Lipitor", form: "20 mg", instructions: "" }] }]);
  assert.equal(run.result.text, "Coumadin, acetylsalicylic acid, Lipitor");
  assert.equal(results(model.requests[1].body)[0].status, "denied");
});

test("settings remove tools and stop outside lookups", async t => {
  const model = await claude(t, [{ content: [use("resolve_medication", { name: "metformin" })] }, said("done"), said("done")]);
  const { store, review } = await service(t, { provider: model.provider });
  store.saveSettings({ memory: "off", useHistory: false, externalLookups: false });
  t.mock.method(globalThis, "fetch", globalThis.fetch);
  await review({ question: "Check a name" });
  assert.ok(!globalThis.fetch.mock.calls.some(call => /rxnav/.test(String(call.arguments[0]))));
  const names = model.requests[0].body.tools.map(tool => tool.name);
  for (const name of ["remember", "recall", "lookup_drug_label"]) assert.ok(!names.includes(name), name);
  assert.match(results(model.requests[1].body)[0].result.identitySource, /not performed/);
});

test("when Claude fails, the built-in planner continues from the same evidence", async t => {
  const model = await claude(t, [resolveAll, { status: 529 }]);
  const { review } = await service(t, { provider: model.provider });
  const run = await review({ question: "Check interactions" });
  assert.equal(run.status, "completed");
  assert.equal(run.provider, "offline");
  assert.match(find(run, "notice")[0].message, /temporarily unavailable.*built-in planner/);
  assert.equal(find(run, "tool").filter(item => item.tool === "resolve_medication").length, 2, "names are not checked again");

  const rejected = await claude(t, [{ status: 401 }]);
  const other = await service(t, { provider: rejected.provider });
  assert.match(find(await other.review({ question: "Check interactions" }), "notice")[0].message, /credentials/);
});

test("refusals and truncated replies never run tools", async t => {
  const call = () => use("remember", { kind: "fact", content: "x" });
  const refusal = await claude(t, [{ content: [call()], stop_reason: "refusal" }]);
  const first = await service(t, { provider: refusal.provider });
  const refused = await first.review({ question: "Check interactions" });
  assert.deepEqual([refused.status, types(refused).includes("tool")], ["failed", false]);
  assert.equal(refused.input_tokens, 1000, "usage from a refusal is counted");
  const cut = await claude(t, [{ content: [call()], stop_reason: "max_tokens" }]);
  const second = await service(t, { provider: cut.provider });
  const run = await second.review({ question: "Check interactions" });
  assert.equal(run.status, "completed");
  assert.ok(!types(run).includes("approval"));
});

test("a photo reaches Claude, and is refused without it", async t => {
  const image = { mediaType: "image/png", data: "iVBORw0KGgo=" };
  const model = await claude(t, [said("I can read one label.")]);
  const { review, store } = await service(t, { provider: model.provider });
  const run = await review({ question: "Read this", image });
  assert.deepEqual(model.requests[0].body.messages[0].content[0], { type: "image", source: { type: "base64", media_type: "image/png", data: image.data } });
  assert.ok(!JSON.stringify([store.getRun(run.id), run.events]).includes(image.data), "the photo is not stored");
  const offline = await service(t);
  assert.throws(() => offline.agent.start({ question: "Read this", image }), /needs Claude/);
});

test("step and repeat limits end a run with what was found, and a run can be cancelled", async t => {
  const stuck = () => ({ content: [use("lookup_evidence", { drug: "Coumadin" })] });
  const model = await claude(t, [resolveAll, screen, stuck]);
  const { review } = await service(t, { provider: model.provider, env: { MAX_STEPS: "6" } });
  const run = await review({ question: "Do these interact?" });
  assert.equal(run.steps, 6);
  assert.equal(run.result.compiledBy, "fallback");
  assert.match(run.result.limitations[0], /step limit/);
  assert.match(results(model.requests[5].body)[0].error, /already failed twice|required/);

  const slow = await service(t, { provider: { name: "claude", model: "m", next: ({ signal }) => new Promise((_r, reject) => signal.addEventListener("abort", () => reject(signal.reason))) } });
  const { id } = slow.agent.start({ question: "Wait", medications: list, sleep });
  await slow.agent.cancel(id);
  assert.equal(slow.store.getRun(id).status, "cancelled");
  assert.equal(slow.agent.isActive(id), false);
});

test("a failing service is retried, then paused, and later runs are told", async t => {
  let calls = 0;
  const lookup = drug => use("lookup_drug_label", { drug, section: "interactions" });
  const model = await claude(t, [
    { content: [lookup("a")] }, { content: [lookup("b")] }, { content: [lookup("c")] }, said("The label service is unavailable."), said("Hello.")
  ]);
  const { review, breaker } = await service(t, { provider: model.provider, fetch: async () => { calls++; throw new Error("down"); } });
  const run = await review({ question: "Read the labels" });
  assert.equal(run.status, "completed");
  assert.equal(calls, 3, "two attempts, then one that opens the breaker");
  assert.deepEqual(breaker.open(), ["openFDA"]);
  assert.match(results(model.requests[3].body)[0].error, /paused/);
  await review({ question: "Hi" });
  assert.match(model.requests[4].body.messages[0].content[0].text, /openFDA has been failing/);
});

test("follow-ups carry the conversation, saved lessons and earlier reviews", async t => {
  let ids;
  const model = await claude(t, [resolveAll, screen, body => { ids = flagged(body); return reviewOf(ids); }, said("Yes.")]);
  const { memory, review, store } = await service(t, { provider: model.provider });
  const first = await review({ question: "Do these interact?" });
  await memory.save({ kind: "lesson", content: "Explain interactions with less jargon." });
  await review({ question: "Is that interaction in your records?", conversationId: first.conversation_id });
  const followUp = model.requests[3].body.messages;
  assert.deepEqual(followUp.map(message => message.role), ["user", "assistant", "user"]);
  assert.match(followUp[1].content, /One pair is flagged/);
  assert.match(followUp[2].content[0].text, /less jargon/);
  assert.doesNotMatch(followUp[2].content[0].text, /related_earlier_reviews/, "history is not repeated");
  await review({ question: "Anything new?" });
  assert.match(model.requests[4].body.messages[0].content[0].text, /related_earlier_reviews[\s\S]*One pair is flagged/);
  store.deleteRun(first.id);
  await review({ question: "Anything new?" });
  assert.doesNotMatch(JSON.stringify(model.requests[5].body.messages), /One pair is flagged/, "a deleted review is not recalled");
});
