import Ajv from "ajv";
import { setTimeout as sleep } from "node:timers/promises";

const ajv = new Ajv();
const EFFECTS = ["read", "external", "write", "control"];

export class ToolError extends Error {
  /** recoverable marks failures worth retrying, such as a timeout or a busy service. */
  constructor(message, { recoverable = false } = {}) {
    super(message);
    this.name = "ToolError";
    this.recoverable = recoverable;
  }
}

async function withTimeout(work, ms, signal) {
  if (signal?.aborted) throw signal.reason;
  const controller = new AbortController();
  let timer, onAbort;
  const stopped = new Promise((_resolve, reject) => {
    if (ms) timer = setTimeout(() => { reject(new ToolError(`Timed out after ${ms} ms.`, { recoverable: true })); controller.abort(); }, ms);
    onAbort = () => { reject(signal.reason); controller.abort(); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try { return await Promise.race([work(controller.signal), stopped]); }
  finally { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); }
}

/**
 * One place where every tool call is validated, authorized, approved, timed and retried.
 *
 * A tool declares:
 *   effect        read | external (leaves this computer) | write (changes stored data) | control
 *   available     (ctx) => boolean, from the user's settings
 *   approval      (input, ctx) => { title, ... } to pause for a person; required for write tools
 *   handler       async (input, ctx, signal) => JSON-serializable result
 *   internal      reachable only from server code, never offered to the model
 *   timeoutMs, retries, dependency (circuit breaker name), failed(result) => boolean
 */
export function createRegistry({ breaker, backoffMs = 400 }) {
  const tools = new Map();
  const allowed = (tool, ctx) => !tool.available || tool.available(ctx);

  return {
    register(tool) {
      if (tools.has(tool.name)) throw new Error("Duplicate tool: " + tool.name);
      if (!EFFECTS.includes(tool.effect)) throw new Error("Unknown effect for " + tool.name);
      if (tool.effect === "write" && !tool.approval) throw new Error(`Write tool ${tool.name} must request approval`);
      tools.set(tool.name, { timeoutMs: 15000, retries: 0, ...tool, validate: ajv.compile(tool.input_schema) });
      return this;
    },
    get: name => tools.get(name),
    /** Definitions in registration order, so a run always sends the same tool list. */
    definitions: ctx => [...tools.values()].filter(tool => !tool.internal && allowed(tool, ctx))
      .map(({ name, description, input_schema }) => ({ name, description, input_schema })),

    async execute(name, input, ctx, { internal = false } = {}) {
      const started = performance.now();
      const finish = (status, result, attempts = 0, serviceFailed = false) =>
        ({ status, result, attempts, serviceFailed, ms: Math.round(performance.now() - started) });
      const tool = tools.get(name);
      if (!tool || (tool.internal && !internal) || !allowed(tool, ctx)) return finish("error", { error: `The tool ${JSON.stringify(String(name).slice(0, 60))} is not available in this review.` });
      if (!tool.validate(input)) return finish("error", { error: "Invalid input: " + ajv.errorsText(tool.validate.errors, { dataVar: "input" }) });
      if (tool.dependency && tool.stopWhenOpen !== false && breaker.isOpen(tool.dependency)) {
        return finish("error", { error: `${tool.dependency} failed repeatedly and is paused for a few minutes. Continue without it and say so.` });
      }
      if (tool.approval) {
        const request = tool.approval(input, ctx);
        if (!await ctx.approve({ tool: name, ...request })) return finish("denied", { status: "denied", reason: "The user declined this action. Do not request it again." });
      }
      const attemptsAllowed = 1 + tool.retries;
      for (let attempt = 1; ; attempt++) {
        let result, error;
        try { result = await withTimeout(signal => tool.handler(input, ctx, signal), tool.timeoutMs, ctx.signal); }
        catch (caught) {
          if (ctx.signal?.aborted) throw ctx.signal.reason;
          error = caught;
        }
        const failed = error ? true : Boolean(tool.failed?.(result, ctx));
        // A rejected input says nothing about the service, so only recoverable errors count against it.
        if (tool.dependency && (!error || error.recoverable)) breaker.record(tool.dependency, !failed);
        const retry = failed && attempt < attemptsAllowed && (!error || error.recoverable) &&
          !(tool.dependency && breaker.isOpen(tool.dependency));
        if (retry) { await sleep(backoffMs * 2 ** (attempt - 1), undefined, { signal: ctx.signal }).catch(() => {}); continue; }
        if (ctx.signal?.aborted) throw ctx.signal.reason;
        if (!error) return finish(["insufficient_evidence", "invalid_request"].includes(result?.status) ? "limited" : "ok", result, attempt, failed);
        if (!(error instanceof ToolError)) ctx.logger?.error("tool_exception", { tool: name, error: error.name });
        return finish("error", { error: error instanceof ToolError ? error.message : "The tool failed unexpectedly." }, attempt);
      }
    }
  };
}
