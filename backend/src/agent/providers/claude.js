import Anthropic from "@anthropic-ai/sdk";

/** A model failure the agent can act on. "refusal" ends the run; other codes allow the offline planner to continue. */
export class ProviderError extends Error {
  constructor(code, message, usage = null, model = null) {
    super(message);
    this.name = "ProviderError";
    Object.assign(this, { code, usage, model });
  }
}

// US dollars per million tokens, used for the estimate in the activity view.
// Rates checked December 2026. Unlisted models show no estimate.
const PRICES = {
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: .2 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: .2 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: .1 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: .1 }
};
export function estimateCost(model, usage) {
  const price = PRICES[model];
  if (!price) return null;
  return (usage.input * price.input + usage.output * price.output + usage.cacheRead * price.cacheRead +
    usage.cacheWrite * price.input * 1.25) / 1e6;
}

// Models whose safety classifiers can decline a request and that accept a server-side fallback.
const FALLBACK_MODELS = new Set(["claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-6",
  "claude-sonnet-5-5", "claude-fable-5-2", "claude-fable-5-1"]);

function translate(error) {
  if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
    return new ProviderError("credentials", "Claude did not accept the configured credentials.");
  }
  if (error instanceof Anthropic.RateLimitError) return new ProviderError("busy", "Claude's rate limit was reached.");
  if (error instanceof Anthropic.APIConnectionError) return new ProviderError("unreachable", "Claude could not be reached.");
  if (error instanceof Anthropic.APIError && error.status >= 500) return new ProviderError("busy", "Claude is temporarily unavailable.");
  if (error instanceof Anthropic.APIError) return new ProviderError("request", `Claude rejected the request (HTTP ${error.status}). Check CLAUDE_MODEL and the account settings.`);
  // The SDK throws its base error when no credentials can be found.
  if (error instanceof Anthropic.AnthropicError) return new ProviderError("credentials", "No usable Claude credentials were found.");
  return error;
}

export function createClaudeProvider({ model, effort, client = new Anthropic(), logger }) {
  async function request({ system, tools, messages, signal }) {
    const fallback = FALLBACK_MODELS.has(model)
      ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : {};
    let response;
    try {
      // The SDK retries connection errors, 429 and 5xx responses twice with backoff.
      response = await client.beta.messages.create({
        model, max_tokens: 16000, system, tools, messages,
        output_config: { effort }, cache_control: { type: "ephemeral" }, ...fallback
      }, { signal, timeout: 120000 });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof Anthropic.APIError) logger?.warn("model_error", { status: error.status ?? null, requestId: error.requestID ?? null, type: error.name });
      throw translate(error);
    }
    const u = response.usage;
    return { content: response.content, stopReason: response.stop_reason, model: response.model,
      usage: { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 } };
  }

  return {
    name: "claude", model,
    async next(input) {
      const response = await request(input);
      // Calls are run only for tool_use. Any other early stop can leave a call half written.
      if (response.stopReason === "tool_use" || response.stopReason === "end_turn") return response;
      if (response.stopReason === "refusal") throw new ProviderError("refusal", "Claude declined to answer this request.", response.usage, response.model);
      throw new ProviderError("incomplete", "Claude's reply was cut short.", response.usage, response.model);
    }
  };
}
