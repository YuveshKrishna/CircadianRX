import { createServer } from "node:http";
import { once } from "node:events";
import Anthropic from "@anthropic-ai/sdk";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createClaudeProvider } from "../src/agent/providers/claude.js";
import { silentLogger } from "../src/logger.js";
import { openStore } from "../src/storage/database.js";

/** Medicines that resolve through the demo alias map, so these runs need no network. */
export const list = [
  { name: "Coumadin", form: "tablet 5 mg", instructions: "Take at 11:30 pm" },
  { name: "acetylsalicylic acid", form: "81 mg", instructions: "08:00 with food" }
];
export const sleep = { start: 23, end: 7 };

export async function service(t, { env = {}, ...overrides } = {}) {
  const config = loadConfig({ AGENT_PROVIDER: "offline", PORT: "0", ...env });
  const built = createApp(config, { store: openStore(":memory:"), logger: silentLogger, backoffMs: 1,
    fetch: async () => { throw new Error("No network in tests"); }, ...overrides });
  const server = built.app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { await built.close(); server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, headers = {}) => {
    const response = await fetch(base + "/api" + path, { method,
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, headers: response.headers, data };
  };
  /** Start a review, answer its requests with `respond`, and return the stored outcome. */
  const review = async (body, respond = () => {}) => {
    const { id } = built.agent.start({ medications: list, sleep, ...body });
    await new Promise(resolve => built.agent.subscribe(id, 0, event => {
      if (["question", "approval"].includes(event.type)) queueMicrotask(() => respond(event, id));
    }, resolve));
    const run = built.store.getRun(id);
    return { ...run, id, events: built.store.events(id) };
  };
  return { ...built, base, call, review };
}

/**
 * A local Messages API stand-in. Requests go through the real SDK, so serialization,
 * retries and error classes are exercised. Each turn is a function of the request body.
 */
export async function claude(t, turns, { model = "claude-opus-5-6", maxRetries = 0 } = {}) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ body, headers: request.headers });
    const turn = turns[Math.min(requests.length, turns.length) - 1];
    const reply = typeof turn === "function" ? turn(body, requests.length) : turn;
    const { status = 200, ...message } = reply;
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(status !== 200 ? { type: "error", error: { type: "api_error", message: "stub" } } : {
      id: "msg_" + requests.length, type: "message", role: "assistant", model, stop_sequence: null,
      stop_reason: message.content?.some(block => block.type === "tool_use") ? "tool_use" : "end_turn",
      usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 }, ...message }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const client = new Anthropic({ apiKey: "test-key", baseURL: `http://127.0.0.1:${server.address().port}`, maxRetries });
  return { requests, provider: createClaudeProvider({ model, effort: "medium", client, logger: silentLogger }) };
}

let serial = 0;
export const use = (name, input) => ({ type: "tool_use", id: "toolu_" + ++serial, name, input });
/** Results returned to the model in its latest turn, parsed and in call order. */
export const results = body => body.messages.at(-1).content.filter(block => block.type === "tool_result")
  .map(block => ({ ...JSON.parse(block.content), isError: block.is_error ?? false }));
export const said = text => ({ content: [{ type: "text", text }] });
