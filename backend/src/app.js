import { readFile } from "node:fs/promises";
import path from "node:path";
import Ajv from "ajv";
import express from "express";
import { createAgent, RequestError } from "./agent/runner.js";
import { createClaudeProvider } from "./agent/providers/claude.js";
import { createOfflineProvider } from "./agent/providers/offline.js";
import { createMemoryService, MAX_MEMORY_LENGTH, MEMORY_KINDS } from "./memory/MemoryService.js";
import { createEmbedder } from "./memory/similarity.js";
import { createAuth, createLimiter, pagePolicy, sameSiteOnly, securityHeaders } from "./security.js";
import { openStore } from "./storage/database.js";
import { createBreaker } from "./tools/breaker.js";
import { createCatalog, saveReport } from "./tools/catalog.js";
import { createLogger } from "./logger.js";

const ajv = new Ajv();
const text = maxLength => ({ type: "string", maxLength, pattern: "\\S" });
const body = (properties, required = Object.keys(properties)) =>
  ajv.compile({ type: "object", additionalProperties: false, properties, required });
const hour = { type: "integer", minimum: 0, maximum: 23 };
const checks = {
  run: body({
    question: text(800), conversationId: { type: "string", pattern: "^[0-9a-f-]{36}$" },
    medications: { type: "array", maxItems: 40, items: { type: "object", additionalProperties: false, required: ["name"],
      properties: { name: text(120), form: { type: "string", maxLength: 200 }, instructions: { type: "string", maxLength: 500 } } } },
    sleep: { type: ["object", "null"], additionalProperties: false, required: ["start", "end"], properties: { start: hour, end: hour } },
    image: { type: "object", additionalProperties: false, required: ["mediaType", "data"],
      properties: { mediaType: { type: "string" }, data: { type: "string", pattern: "^[A-Za-z0-9+/]+={0,2}$" } } }
  }, ["question"]),
  reply: body({ requestId: text(60), answer: text(800) }),
  decision: body({ requestId: text(60), approved: { type: "boolean" } }),
  feedback: body({ rating: { type: "string", enum: ["up", "down"] }, note: { type: "string", maxLength: MAX_MEMORY_LENGTH } }, ["rating"]),
  report: body({ title: text(120) }),
  memory: body({ kind: { type: "string", enum: MEMORY_KINDS }, content: text(MAX_MEMORY_LENGTH) }),
  memoryEdit: body({ kind: { type: "string", enum: MEMORY_KINDS }, content: text(MAX_MEMORY_LENGTH) }, ["content"]),
  settings: body({ memory: { type: "string", enum: ["ask", "off"] }, useHistory: { type: "boolean" },
    externalLookups: { type: "boolean" }, detail: { type: "string", enum: ["plain", "detailed"] } }, [])
};
const valid = check => (request, _response, next) =>
  next(check(request.body) ? undefined : new RequestError(400, "Check the request: " + ajv.errorsText(check.errors, { dataVar: "input" }) + "."));

// The declared type must match the file's own signature.
const SIGNATURES = { "image/jpeg": /^\xff\xd8\xff/, "image/png": /^\x89PNG\r\n\x1a\n/, "image/webp": /^RIFF[\s\S]{4}WEBP/, "image/gif": /^GIF8[79]a/ };
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
function checkImage({ mediaType, data }) {
  if (!Object.hasOwn(SIGNATURES, mediaType)) throw new RequestError(400, "Attach a JPEG, PNG, WebP or GIF photo.");
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > MAX_IMAGE_BYTES) throw new RequestError(413, "The photo must be 5 MB or smaller.");
  if (!SIGNATURES[mediaType].test(bytes.subarray(0, 16).toString("latin1"))) throw new RequestError(400, "The photo's contents do not match its file type.");
}

/** Build the HTTP application. Tests replace the store, model provider, fetch and logger. */
export function createApp(config, overrides = {}) {
  const logger = overrides.logger ?? createLogger();
  const store = overrides.store ?? openStore(config.dataDir);
  const interrupted = store.interruptActive();
  const pruned = store.pruneRuns(config.historyDays);
  if (interrupted || pruned) logger.info("history_maintenance", { interrupted, pruned });
  const memory = createMemoryService(store, overrides.embedder ?? createEmbedder(config.embeddings, { logger }));
  const breaker = createBreaker();
  const registry = createCatalog({ breaker, store, memory, fetch: overrides.fetch, backoffMs: overrides.backoffMs });
  const offline = createOfflineProvider();
  const primary = overrides.provider ?? (config.provider === "claude"
    ? createClaudeProvider({ model: config.model, effort: config.effort, logger }) : offline);
  const agent = createAgent({ config, store, memory, registry, breaker, primary, offline, logger });
  const auth = createAuth(config);
  const runLimit = createLimiter(config.limits.runsPerHour, 3600000);

  const app = express();
  app.disable("x-powered-by");
  app.use(securityHeaders);
  app.get("/api/health", (_request, response) => { response.json({ status: "ok" }); });

  const api = express.Router();
  api.use(sameSiteOnly(config));
  api.use((_request, response, next) => { response.set("Cache-Control", "no-store"); next(); });
  const json = express.json({ limit: "64kb" });
  // Base64 adds a third to the photo's size.
  const largeJson = express.json({ limit: "7mb" });

  api.get("/status", (request, response) => {
    const signedIn = auth.signedIn(request);
    response.json({ signedIn, tokenRequired: auth.required,
      ...(signedIn ? { provider: primary.name, model: primary.model, settings: store.getSettings(), photos: primary.name === "claude" } : {}) });
  });
  api.post("/session", json, auth.signIn);
  api.delete("/session", auth.signOut);
  api.use(auth.guard);

  const found = (value, what) => { if (!value) throw new RequestError(404, `That ${what} no longer exists.`); return value; };
  const summary = run => ({ id: run.id, conversationId: run.conversation_id, question: run.question, status: run.status, provider: run.provider,
    error: run.error, createdAt: run.created_at, activeMs: run.active_ms, rating: run.rating, summary: run.result?.summary ?? run.result?.text ?? null });

  api.post("/runs", largeJson, valid(checks.run), (request, response) => {
    const { sleep, image } = request.body;
    if (sleep && sleep.start === sleep.end) throw new RequestError(400, "Sleep start and wake hours must differ.");
    if (image) checkImage(image);
    if (!runLimit("runs")) throw new RequestError(429, "The hourly review limit was reached. Try again later.");
    response.status(202).json(agent.start(request.body));
  });
  api.get("/runs", (_request, response) => { response.json({ runs: store.listRuns().map(summary) }); });
  api.delete("/runs", (_request, response) => { response.json({ deleted: store.clearRuns() }); });
  api.get("/runs/:id", (request, response) => {
    const run = found(store.getRun(request.params.id), "review");
    response.json({ ...summary(run), result: run.result, steps: run.steps, events: store.events(run.id) });
  });
  api.delete("/runs/:id", (request, response) => {
    if (agent.isActive(request.params.id)) throw new RequestError(409, "Cancel this review before deleting it.");
    found(store.deleteRun(request.params.id), "review");
    response.json({ deleted: 1 });
  });
  api.get("/runs/:id/events", (request, response) => {
    const run = found(store.getRun(request.params.id), "review");
    const after = Number(request.headers["last-event-id"] ?? 0);
    response.set({ "Content-Type": "text/event-stream", Connection: "keep-alive", "X-Accel-Buffering": "no" }).flushHeaders();
    const heartbeat = setInterval(() => response.write(": waiting\n\n"), 20000);
    let unsubscribe = () => {};
    const close = () => { clearInterval(heartbeat); unsubscribe(); };
    response.on("close", close);
    unsubscribe = agent.subscribe(run.id, Number.isInteger(after) ? after : 0,
      event => response.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`),
      () => { response.write("event: end\ndata: {}\n\n"); response.end(); });
  });
  api.post("/runs/:id/reply", json, valid(checks.reply), (request, response) => {
    agent.reply(request.params.id, request.body.requestId, request.body.answer.trim());
    response.json({ status: "ok" });
  });
  api.post("/runs/:id/decision", json, valid(checks.decision), (request, response) => {
    agent.decide(request.params.id, request.body.requestId, request.body.approved);
    response.json({ status: "ok" });
  });
  api.post("/runs/:id/cancel", async (request, response) => { await agent.cancel(request.params.id); response.json({ status: "ok" }); });
  api.post("/runs/:id/feedback", json, valid(checks.feedback), async (request, response) => {
    const run = found(store.getRun(request.params.id), "review");
    const note = request.body.note?.trim() || null;
    store.updateRun(run.id, { rating: request.body.rating, feedback: note });
    // A typed note is the person's own instruction for next time, so it becomes a lesson.
    const saved = note && store.getSettings().memory !== "off" ? await memory.save({ kind: "lesson", content: note, runId: run.id }) : null;
    response.json({ status: "ok", remembered: Boolean(saved) });
  });
  api.post("/runs/:id/report", json, valid(checks.report), (request, response) => {
    const run = found(store.getRun(request.params.id), "review");
    if (run.result?.type !== "review") throw new RequestError(409, "Only a finished review can be saved.");
    response.status(201).json(saveReport(store, { title: request.body.title.trim(), runId: run.id, result: run.result }));
  });

  api.get("/memories", (_request, response) => { response.json({ memories: memory.list() }); });
  api.post("/memories", json, valid(checks.memory), async (request, response) => { response.status(201).json(await memory.save(request.body)); });
  api.put("/memories/:id", json, valid(checks.memoryEdit), async (request, response) => { response.json(found(await memory.edit(request.params.id, request.body), "memory")); });
  api.delete("/memories/:id", (request, response) => { found(store.deleteMemory(request.params.id), "memory"); response.json({ deleted: 1 }); });
  api.delete("/memories", (_request, response) => { response.json({ deleted: store.clearMemories() }); });

  api.get("/reports", (_request, response) => { response.json({ reports: store.listReports().map(({ id, title, created_at }) => ({ id, title, createdAt: created_at })) }); });
  api.get("/reports/:id", (request, response) => {
    const markdown = store.readReport(request.params.id);
    found(markdown !== null, "report");
    response.attachment(request.params.id + ".md").type("text/markdown").send(markdown);
  });
  api.delete("/reports/:id", (request, response) => { found(store.deleteReport(request.params.id), "report"); response.json({ deleted: 1 }); });

  api.get("/settings", (_request, response) => { response.json(store.getSettings()); });
  api.put("/settings", json, valid(checks.settings), (request, response) => { response.json(store.saveSettings(request.body)); });
  api.get("/metrics", (_request, response) => { response.json({ ...store.metrics(), pausedServices: breaker.open(), limits: config.limits }); });
  api.use((_request, _response, next) => next(new RequestError(404, "Unknown address.")));
  app.use("/api", api);

  // Serving the page from here keeps the browser and the API on one origin.
  app.get(["/", "/index.html"], async (_request, response) => {
    const html = await readFile(path.join(config.frontendDir, "index.html"), "utf8");
    response.set({ "Content-Security-Policy": pagePolicy(html), "Cache-Control": "no-cache" }).type("html").send(html);
  });
  app.use(express.static(config.frontendDir, { index: false }));

  app.use((error, _request, response, next) => {
    if (response.headersSent) return next(error);
    if (error instanceof RequestError) return response.status(error.status).json({ error: error.message });
    if (error instanceof RangeError) return response.status(400).json({ error: error.message });
    if (error.type === "entity.too.large") return response.status(413).json({ error: "The request is too large." });
    if (error.type === "entity.parse.failed" || error.expose) return response.status(error.status ?? 400).json({ error: "The request could not be read." });
    logger.error("request_exception", { error: error.name, at: String(error.stack ?? "").split("\n")[1]?.trim() });
    response.status(500).json({ error: "The server could not complete the request." });
  });

  return { app, agent, store, memory, registry, breaker, logger, provider: primary,
    async close() { await agent.shutdown(); store.close(); } };
}
