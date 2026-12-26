import { fileURLToPath } from "node:url";
import path from "node:path";

const backendRoot = fileURLToPath(new URL("..", import.meta.url));
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
const PROVIDERS = ["auto", "claude", "offline"];

function integer(env, name, fallback, min, max) {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

function choice(env, name, fallback, allowed) {
  const value = env[name]?.trim() || fallback;
  if (!allowed.includes(value)) throw new Error(`${name} must be one of: ${allowed.join(", ")}.`);
  return value;
}

export function loadConfig(env = process.env) {
  const host = env.HOST?.trim() || "127.0.0.1";
  const accessToken = env.ACCESS_TOKEN?.trim() || "";
  if (!LOOPBACK.has(host) && accessToken.length < 16) {
    throw new Error("Set ACCESS_TOKEN (16 or more characters) before listening on a network address.");
  }
  if (accessToken && accessToken.length < 16) throw new Error("ACCESS_TOKEN must have at least 16 characters.");

  const requested = choice(env, "AGENT_PROVIDER", "auto", PROVIDERS);
  const hasCredentials = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_PROFILE"]
    .some(name => env[name]?.trim());

  return Object.freeze({
    host,
    port: integer(env, "PORT", 3001, 0, 65535),
    allowedHosts: (env.ALLOWED_HOSTS || "").split(",").map(name => name.trim().toLowerCase()).filter(Boolean),
    accessToken,
    provider: requested === "auto" ? (hasCredentials ? "claude" : "offline") : requested,
    model: env.CLAUDE_MODEL?.trim() || "claude-opus-5-6",
    effort: choice(env, "CLAUDE_EFFORT", "medium", EFFORTS),
    dataDir: path.resolve(backendRoot, env.DATA_DIR?.trim() || "data"),
    frontendDir: path.resolve(backendRoot, "../circadianrx"),
    historyDays: integer(env, "HISTORY_DAYS", 90, 1, 3650),
    embeddings: env.EMBEDDINGS_MODEL?.trim()
      ? { model: env.EMBEDDINGS_MODEL.trim(), url: env.OLLAMA_URL?.trim() || "http://127.0.0.1:11434" }
      : null,
    limits: Object.freeze({
      steps: integer(env, "MAX_STEPS", 14, 2, 50),
      toolCalls: integer(env, "MAX_TOOL_CALLS", 80, 1, 500),
      tokens: integer(env, "MAX_RUN_TOKENS", 300000, 5000, 5000000),
      activeMs: integer(env, "MAX_RUN_SECONDS", 300, 10, 3600) * 1000,
      waitMs: integer(env, "MAX_WAIT_MINUTES", 30, 1, 1440) * 60000,
      activeRuns: integer(env, "MAX_ACTIVE_RUNS", 3, 1, 50),
      runsPerHour: integer(env, "MAX_RUNS_PER_HOUR", 60, 1, 10000)
    })
  });
}
