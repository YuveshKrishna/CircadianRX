import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { createToolSession } from "../tools/session.js";
import { createLedger, recordEvidence } from "./evidence.js";
import { adviceProblems, buildResult, composeReview } from "./review.js";
import { openingMessages, SYSTEM_PROMPT } from "./prompt.js";
import { estimateCost, ProviderError } from "./providers/claude.js";

const HISTORY_TURNS = 6;
const PARALLEL_CALLS = 3;
const MAX_REJECTIONS = 3;

/** The person, or the server shutting down, ended the run. */
class RunStopped extends Error {}
/** A budget ran out. Whatever the tools established is still reported. */
class RunLimit extends Error {}
class RunFailed extends Error {}
export class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/**
 * Runs the observe, reason, act loop. One planner turn chooses tool calls, the registry
 * executes them, results are recorded as evidence and returned, and the loop repeats until
 * a verified review is accepted or a budget is reached.
 */
export function createAgent({ config, store, memory, registry, breaker, primary, offline, logger }) {
  const { limits } = config;
  const active = new Map();

  function operationalNotes() {
    const notes = breaker.open().map(service => `${service} has been failing and is paused. Do not plan around it.`);
    const weak = registry.definitions({ settings: { memory: "off", useHistory: false, externalLookups: true } }).map(tool => tool.name).filter(name => {
      const calls = store.recentToolCalls(name, 10);
      return calls.length >= 4 && calls.filter(call => call.status === "error").length > calls.length / 2;
    });
    if (weak.length) notes.push(`Often failing recently: ${weak.join(", ")}. Have an alternative ready.`);
    const counts = new Map();
    for (const { problems } of store.recentRejections(20)) for (const code of new Set(problems.map(p => p.code))) counts.set(code, (counts.get(code) || 0) + 1);
    const advice = {
      missing_finding: "Recent reviews were rejected for leaving out a must_be_reported finding.",
      unknown_evidence: "Recent reviews were rejected for citing evidence IDs that do not exist.",
      wrong_evidence: "Recent reviews were rejected for interaction claims without interaction evidence.",
      treatment_advice: "Recent reviews were rejected for wording that directed treatment or claimed safety."
    };
    for (const [code, count] of counts) if (count >= 2 && advice[code]) notes.push(advice[code]);
    return notes;
  }

  function createState(id, input, settings) {
    const controller = new AbortController();
    const state = {
      ...input, id, settings, controller, emitter: new EventEmitter().setMaxListeners(50), seq: 0,
      trace: [], ledger: createLedger(input.medications), messages: [], plan: null, waiter: null, provider: null,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: null, modelMs: 0, steps: 0,
      failures: new Map(), reminded: false, activeMs: 0, clockStarted: null, timer: null
    };
    state.emit = (type, data = {}) => {
      const event = store.addEvent(id, ++state.seq, type, data);
      state.emitter.emit("event", event);
    };
    const lookupsAllowed = () => settings.externalLookups && !breaker.isOpen("RxNorm");
    state.ctx = {
      runId: id, settings, ledger: state.ledger, medications: state.medications, signal: controller.signal, logger,
      session: createToolSession({ allowLookup: lookupsAllowed }), lookupsAllowed, rejections: 0, result: null,
      emit: state.emit,
      setPlan(steps) { state.plan = steps; state.emit("plan", { steps }); },
      compiledBy: () => state.provider.name === "claude" ? "claude" : "offline",
      ask: question => waitFor(state, "awaiting_user", "question", { question }),
      approve: request => waitFor(state, "awaiting_approval", "approval", request),
      call: (name, args) => runTool(state, { name, input: args }, { internal: true })
    };
    return state;
  }

  // Only working time counts toward the limit, not time spent waiting for a person.
  function startClock(state) {
    state.clockStarted = performance.now();
    state.timer = setTimeout(() => state.controller.abort(new RunLimit("The review reached its time limit.")), Math.max(0, limits.activeMs - state.activeMs));
  }
  function stopClock(state) {
    clearTimeout(state.timer);
    if (state.clockStarted !== null) state.activeMs += performance.now() - state.clockStarted;
    state.clockStarted = null;
  }

  function setStatus(state, status, extra = {}) {
    store.updateRun(state.id, { status, ...extra });
    state.emit("status", { status });
  }

  async function waitFor(state, status, type, payload) {
    const { signal } = state.controller;
    if (signal.aborted) throw signal.reason;
    stopClock(state);
    const requestId = randomUUID();
    let onAbort, timer;
    try {
      const answered = new Promise((resolve, reject) => {
        state.waiter = { type, requestId, resolve };
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => state.controller.abort(new RunStopped("No reply arrived in time, so the review was closed.")), limits.waitMs);
      });
      setStatus(state, status);
      state.emit(type, { requestId, ...payload });
      const value = await answered;
      state.emit(type === "question" ? "answer" : "decision", type === "question" ? { requestId, answer: value } : { requestId, approved: value });
      return value;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      state.waiter = null;
      if (!signal.aborted) { setStatus(state, "running"); startClock(state); }
    }
  }

  async function runTool(state, { name, input }, options) {
    const tool = registry.get(name);
    const callId = randomUUID();
    const visible = Boolean(tool?.label);
    const signature = name + JSON.stringify(input);
    if (visible) {
      let label = name;
      try { label = tool.label(input, state.ctx); } catch { /* Input is validated next. */ }
      state.emit("tool", { callId, tool: name, label });
    }
    let outcome;
    if (state.trace.length >= limits.toolCalls) {
      outcome = { status: "error", attempts: 0, ms: 0, result: { error: "The tool call limit for this review was reached. Submit the review with what you have." } };
    } else if ((state.failures.get(signature) ?? 0) >= 2) {
      outcome = { status: "error", attempts: 0, ms: 0, result: { error: "This exact call already failed twice. Use a different input or continue without it." } };
    } else {
      outcome = await registry.execute(name, input, state.ctx, options);
    }
    const { status, result, attempts, ms, serviceFailed } = outcome;
    const failed = status === "error" || serviceFailed;
    if (status === "error") state.failures.set(signature, (state.failures.get(signature) ?? 0) + 1);
    const evidence = status === "error" || status === "denied" ? [] : recordEvidence(state.ledger, name, input, result);
    state.trace.push({ name, input, status, result });
    if (tool) store.addToolCall({ runId: state.id, tool: name, status: failed ? "error" : status, attempts: Math.max(1, attempts), ms,
      error: failed ? String(result.error ?? tool.dependency + " unavailable").slice(0, 200) : null });
    if (visible) {
      const detail = status === "denied" ? "You declined" : status === "error" ? result.error : tool.outcome(result);
      state.emit("tool_done", { callId, tool: name, status: failed ? "error" : status, detail: String(detail ?? "").slice(0, 300), ms, attempts });
    }
    return { status, result, evidence };
  }

  async function runCalls(state, calls) {
    const outputs = new Map();
    const run = async call => {
      const { status, result, evidence } = await runTool(state, call);
      outputs.set(call.id, { type: "tool_result", tool_use_id: call.id,
        content: JSON.stringify(evidence.length ? { ...result, evidence } : result), ...(status === "error" ? { is_error: true } : {}) });
    };
    const isPlan = call => call.name === "update_plan";
    const isParallel = call => ["read", "external"].includes(registry.get(call.name)?.effect);
    for (const call of calls.filter(isPlan)) await run(call);
    const queue = calls.filter(isParallel);
    await Promise.all(Array.from({ length: Math.min(PARALLEL_CALLS, queue.length) }, async () => {
      while (queue.length) await run(queue.shift());
    }));
    // Questions, approvals, writes and submission go one at a time, after the checks they depend on.
    for (const call of calls.filter(call => !isPlan(call) && !isParallel(call))) await run(call);
    return calls.map(call => outputs.get(call.id));
  }

  function addUsage(state, usage, model) {
    if (!usage) return;
    for (const key of Object.keys(state.usage)) state.usage[key] += usage[key] ?? 0;
    const cost = estimateCost(model, usage);
    if (cost !== null) state.cost = (state.cost ?? 0) + cost;
  }

  async function nextTurn(state) {
    const request = { system: SYSTEM_PROMPT, tools: state.tools, messages: state.messages, signal: state.controller.signal, state };
    const started = performance.now();
    try {
      const response = await state.provider.next(request);
      addUsage(state, response.usage, response.model);
      return response;
    } catch (error) {
      if (state.controller.signal.aborted || !(error instanceof ProviderError)) throw error;
      addUsage(state, error.usage, error.model);
      logger.warn("provider_failed", { run: state.id, code: error.code });
      if (error.code === "refusal") throw new RunFailed(error.message);
      if (state.image) throw new RunFailed(error.message + " Reading a photo needs Claude. Type the entries instead, or try again.");
      state.provider = offline;
      store.updateRun(state.id, { provider: "offline" });
      state.emit("notice", { level: "warning", message: error.message + " Continuing with the built-in planner." });
      return offline.next(request);
    } finally {
      state.modelMs += performance.now() - started;
      store.updateRun(state.id, { steps: state.steps, model_ms: Math.round(state.modelMs), input_tokens: state.usage.input, output_tokens: state.usage.output,
        cache_read_tokens: state.usage.cacheRead, cache_write_tokens: state.usage.cacheWrite, cost_usd: state.cost });
    }
  }

  async function loop(state) {
    const { ctx, ledger } = state;
    for (;;) {
      if (state.controller.signal.aborted) throw state.controller.signal.reason;
      if (state.steps >= limits.steps) throw new RunLimit("The review reached its step limit.");
      if (Object.values(state.usage).reduce((sum, n) => sum + n, 0) >= limits.tokens) throw new RunLimit("The review reached its token limit.");
      state.steps++;
      const response = await nextTurn(state);
      const calls = response.content.filter(block => block.type === "tool_use");
      if (response.content.length) state.messages.push({ role: "assistant", content: response.content });

      if (response.stopReason === "tool_use" && calls.length) {
        state.messages.push({ role: "user", content: await runCalls(state, calls) });
        if (ctx.result) return ctx.result;
        if (ctx.rejections >= MAX_REJECTIONS) throw new RunLimit("The written review could not be matched to its evidence, so the findings are listed directly.");
        continue;
      }

      const text = response.content.filter(block => block.type === "text").map(block => block.text).join("\n").trim();
      const problems = adviceProblems(text);
      const unsourced = ledger.hasFindings();
      if (text && !problems.length && !unsourced) return { type: "message", text };
      if (state.reminded) throw new RunLimit("The reply could not be matched to its evidence.");
      state.reminded = true;
      const reminder = unsourced ? "Checks were run in this review, so finish by calling submit_review with evidence IDs." :
        problems.length ? "Revise your reply. " + problems.map(problem => problem.message).join(" ") : "Your reply was empty. Answer the question or continue the review.";
      state.messages.push({ role: "user", content: "Automatic check from the CircadianRx server: " + reminder });
    }
  }

  function finish(state, status, { result = null, error = null } = {}) {
    stopClock(state);
    if (state.plan && result?.type === "review") {
      settlePlan(state, step => step.status === "in_progress" ? "done" : step.status === "pending" ? "skipped" : step.status);
    }
    store.updateRun(state.id, { status, result, error, finished_at: Date.now(), active_ms: Math.round(state.activeMs), steps: state.steps });
    if (result) state.emit("result", result);
    state.emit("usage", { ...state.usage, estimatedCostUsd: state.cost, steps: state.steps, activeMs: Math.round(state.activeMs) });
    state.emit("status", { status, ...(error ? { error } : {}) });
    logger.info("run_finished", { run: state.id, status, provider: state.provider?.name, steps: state.steps, tools: state.trace.length, activeMs: Math.round(state.activeMs), compiledBy: result?.compiledBy });
    active.delete(state.id);
    state.emitter.emit("end");
  }
  function settlePlan(state, map) {
    const steps = state.plan.map(step => ({ ...step, status: map(step) }));
    if (JSON.stringify(steps) !== JSON.stringify(state.plan)) state.ctx.setPlan(steps);
  }

  async function drive(state) {
    startClock(state);
    try {
      const { memories, earlierReviews } = await memory.forRun(state, state.settings);
      state.tools = registry.definitions(state.ctx);
      const list = state.ledger.add({ kind: "user", title: "Your medication list and routine", source: "Entered by you", detail: "Not independently verified." });
      if (state.image) state.ledger.add({ kind: "user", title: "Attached photo", source: "Photo you attached, read by Claude", detail: "Check the text against the label." });
      const history = store.conversation(state.conversationId, HISTORY_TURNS).filter(run => run.id !== state.id && run.result);
      state.messages = openingMessages({ ...state, userEvidenceId: list.id, memories, earlierReviews, notes: operationalNotes(), detail: state.settings.detail, history, now: new Date() });
      if (memories.length) state.emit("notice", { level: "info", message: `Using ${memories.length} saved ${memories.length === 1 ? "memory" : "memories"}.` });
      finish(state, "completed", { result: await loop(state) });
    } catch (caught) {
      const error = state.controller.signal.aborted ? state.controller.signal.reason : caught;
      if (error instanceof RunLimit && state.ledger.hasFindings()) {
        const result = buildResult(composeReview(state.ledger), state.ledger, state.medications, "fallback");
        result.limitations.unshift(error.message);
        finish(state, "completed", { result });
      } else if (error instanceof RunStopped) finish(state, "cancelled", { error: error.message });
      else if (error instanceof RunLimit || error instanceof RunFailed) finish(state, "failed", { error: error.message });
      else {
        logger.error("run_exception", { run: state.id, error: error?.name, at: String(error?.stack ?? "").split("\n")[1]?.trim() });
        finish(state, "failed", { error: "The review stopped because of an unexpected error. Try again." });
      }
    }
  }

  function waiting(id, type, requestId) {
    const waiter = active.get(id)?.waiter;
    if (!waiter || waiter.type !== type || waiter.requestId !== requestId) throw new RequestError(409, "This request is no longer waiting for an answer.");
    return waiter;
  }

  return {
    start({ question, medications = [], sleep = null, conversationId = randomUUID(), image = null }) {
      if (active.size >= limits.activeRuns) throw new RequestError(429, "Other reviews are still running. Finish or cancel one first.");
      if (image && primary.name !== "claude") throw new RequestError(400, "Reading a photo needs Claude. Add credentials on the server, or type the entries.");
      const id = randomUUID();
      const input = { question, medications: medications.map(med => ({ ...med })), sleep, conversationId, image };
      const state = createState(id, input, store.getSettings());
      state.provider = primary;
      store.createRun({ id, conversationId, question, input: { medications, sleep, photo: Boolean(image) } });
      store.updateRun(id, { provider: primary.name, model: primary.model });
      active.set(id, state);
      state.emit("status", { status: "running", provider: primary.name });
      state.finished = drive(state);
      return { id, conversationId };
    },
    reply(id, requestId, answer) { waiting(id, "question", requestId).resolve(answer); },
    decide(id, requestId, approved) { waiting(id, "approval", requestId).resolve(approved); },
    cancel(id, message = "You cancelled this review.") {
      const state = active.get(id);
      if (!state) throw new RequestError(409, "This review has already ended.");
      state.controller.abort(new RunStopped(message));
      return state.finished;
    },
    /** Stored events after a sequence number, then live ones. Returns an unsubscribe function. */
    subscribe(id, after, onEvent, onEnd) {
      for (const event of store.events(id, after)) onEvent(event);
      const state = active.get(id);
      if (!state) { onEnd(); return () => {}; }
      state.emitter.on("event", onEvent).once("end", onEnd);
      return () => state.emitter.off("event", onEvent).off("end", onEnd);
    },
    isActive: id => active.has(id),
    finished: id => active.get(id)?.finished ?? Promise.resolve(),
    async shutdown() { await Promise.all([...active.keys()].map(id => this.cancel(id, "The server stopped during this review. Ask again to restart it."))); }
  };
}
