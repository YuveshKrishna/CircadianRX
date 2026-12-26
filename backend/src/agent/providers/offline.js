import { interpret, wantsSave } from "../intent.js";
import { composeReview } from "../review.js";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const say = text => ({ content: [{ type: "text", text }], stopReason: "end_turn", usage, model: null });

/**
 * Rule-based planner with the same interface as a language model. It reads what the run has
 * already established and returns the next tool calls, so it can also take over mid-run.
 */
export function createOfflineProvider() {
  return {
    name: "offline", model: null,
    async next({ state }) {
      const { question, medications, sleep, trace, ledger } = state;
      const intents = interpret(question);
      const visit = intents.includes("visit");
      const wants = name => visit || intents.includes(name);
      if (intents.includes("outside")) {
        return say("I can check your current list against the demo data, review names or clock times, and prepare questions for a pharmacist. A pharmacist or prescriber can advise on treatment decisions. In an emergency, contact your local emergency number now.");
      }
      if (!medications.length) return say("Your medication list is empty. Open My medications, enter a name, then ask again.");

      const results = name => trace.filter(call => call.name === name && ["ok", "limited"].includes(call.status));
      const attempted = name => trace.some(call => call.name === name);
      const call = (name, input) => ({ type: "tool_use", id: `offline_${trace.length}_${counter++}`, name, input });
      let counter = 0;

      const timed = wants("schedule") && sleep;
      const stages = [
        { title: "Check medication names", tool: "resolve_medication" },
        ...(wants("interactions") ? [{ title: "Screen for interactions and duplicates", tool: "screen_interactions" }] : []),
        ...(wants("schedule") ? [{ title: "Build the daily schedule", tool: "build_schedule", blocked: !sleep }] : []),
        ...(timed ? [{ title: "Compare with the sleep window", tool: "detect_conflicts" }] : []),
        { title: "Write the review", tool: "submit_review" }
      ];
      const respond = calls => {
        const current = new Set(calls.map(item => item.name === "get_timing_guidance" ? "build_schedule" : item.name));
        const steps = stages.map(({ title, tool, blocked }) => ({ title,
          status: blocked ? "blocked" : current.has(tool) ? "in_progress" : attempted(tool) ? "done" : "pending" }));
        return { content: [call("update_plan", { steps }), ...calls], stopReason: "tool_use", usage, model: null };
      };

      const key = med => [med.name, med.form ?? "", med.instructions ?? ""].join("\u0000");
      const tried = new Set(trace.filter(item => item.name === "resolve_medication")
        .map(({ input }) => key({ name: input.name, form: input.dose, instructions: input.instructions })));
      const missing = medications.filter(med => !tried.has(key(med)));
      if (missing.length) {
        return respond(missing.map(med => call("resolve_medication", { name: med.name, dose: med.form ?? "", instructions: med.instructions ?? "" })));
      }

      const ids = results("resolve_medication").map(item => item.result.med).filter(Boolean);
      if (!ids.length) return say("None of the names on your list could be read as a medication. Check the spelling against the labels and ask again.");
      const next = [];
      if (wants("interactions") && !attempted("screen_interactions")) next.push(call("screen_interactions", { resolved_meds: ids }));
      const timings = new Map(results("get_timing_guidance").map(item => [item.result.med, item.result.timing]));
      if (timed && !attempted("get_timing_guidance")) next.push(...ids.map(med => call("get_timing_guidance", { med })));
      if (next.length) return respond(next);

      const ready = ids.filter(id => timings.has(id));
      const window = timed && { sleep_start: sleep.start, sleep_end: sleep.end };
      if (timed && ready.length && !attempted("build_schedule")) {
        return respond([call("build_schedule", { meds: ready, timing: ready.map(id => timings.get(id)), ...window })]);
      }
      const events = results("build_schedule").at(-1)?.result.events?.map(row => row.event) ?? [];
      if (timed && events.length && !attempted("detect_conflicts")) return respond([call("detect_conflicts", { events, ...window })]);

      const review = composeReview(ledger);
      if (wants("schedule") && !sleep) review.summary += " Enter distinct sleep start and wake hours to compare times with your sleep.";
      return respond([call("submit_review", { ...review,
        ...(wantsSave(question) ? { save_title: "Medication review " + new Date().toISOString().slice(0, 10) } : {}) })]);
    }
  };
}
