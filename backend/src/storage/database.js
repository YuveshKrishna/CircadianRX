import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export const ACTIVE = ["running", "awaiting_user", "awaiting_approval"];
export const DEFAULT_SETTINGS = Object.freeze({
  memory: "ask",          // ask | off
  useHistory: true,       // let the agent recall earlier reviews
  externalLookups: true,  // RxNorm names and openFDA labels
  detail: "plain"         // plain | detailed
});

const SCHEMA = `
  CREATE TABLE runs (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, question TEXT NOT NULL, input TEXT NOT NULL,
    status TEXT NOT NULL, provider TEXT, model TEXT, result TEXT, error TEXT,
    steps INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0, cost_usd REAL, model_ms INTEGER NOT NULL DEFAULT 0,
    active_ms INTEGER NOT NULL DEFAULT 0, rating TEXT, feedback TEXT,
    created_at INTEGER NOT NULL, finished_at INTEGER);
  CREATE INDEX runs_conversation ON runs (conversation_id, created_at);
  CREATE INDEX runs_created ON runs (created_at);
  CREATE TABLE events (
    run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE, seq INTEGER NOT NULL,
    type TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (run_id, seq));
  CREATE TABLE tool_calls (
    id INTEGER PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
    tool TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL, ms INTEGER NOT NULL,
    error TEXT, at INTEGER NOT NULL);
  CREATE TABLE memories (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, content TEXT NOT NULL,
    run_id TEXT REFERENCES runs (id) ON DELETE SET NULL, vector TEXT, vector_model TEXT,
    uses INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE reports (
    id TEXT PRIMARY KEY, title TEXT NOT NULL, run_id TEXT REFERENCES runs (id) ON DELETE SET NULL,
    created_at INTEGER NOT NULL);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

const RUN_COLUMNS = new Set(["status", "provider", "model", "result", "error", "steps", "input_tokens",
  "output_tokens", "cache_read_tokens", "cache_write_tokens", "cost_usd", "model_ms", "active_ms",
  "rating", "feedback", "finished_at"]);

const parseRun = row => row && { ...row, input: JSON.parse(row.input), result: row.result ? JSON.parse(row.result) : null };

/** SQLite store for runs, activity, memories, saved reports and settings. Use ":memory:" in tests. */
export function openStore(dataDir, { now = Date.now } = {}) {
  const inMemory = dataDir === ":memory:";
  const file = inMemory ? ":memory:" : path.join(dataDir, "circadianrx.db");
  if (!inMemory) mkdirSync(path.join(dataDir, "reports"), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  if (!inMemory) {
    chmodSync(file, 0o600);
    db.exec("PRAGMA journal_mode = WAL");
  }
  // secure_delete overwrites removed rows, so "delete" in the interface removes the text itself.
  db.exec("PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; PRAGMA busy_timeout = 3000");
  if (db.prepare("PRAGMA user_version").get().user_version === 0) {
    db.exec("BEGIN;" + SCHEMA + "PRAGMA user_version = 1; COMMIT;");
  }
  const memoryReports = new Map();
  const statements = new Map();
  function sql(text) {
    if (!statements.has(text)) statements.set(text, db.prepare(text));
    return statements.get(text);
  }
  const reportPath = id => path.join(dataDir, "reports", id + ".md");
  function flush() { if (!inMemory) db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); }

  const store = {
    // ---- runs ----
    createRun({ id, conversationId, question, input }) {
      sql("INSERT INTO runs (id, conversation_id, question, input, status, created_at) VALUES (?, ?, ?, ?, 'running', ?)")
        .run(id, conversationId, question, JSON.stringify(input), now());
    },
    updateRun(id, fields) {
      const names = Object.keys(fields);
      if (!names.length) return;
      if (names.some(name => !RUN_COLUMNS.has(name))) throw new Error("Unknown run column");
      const values = names.map(name => name === "result" && fields[name] ? JSON.stringify(fields[name]) : fields[name]);
      sql(`UPDATE runs SET ${names.map(name => name + " = ?").join(", ")} WHERE id = ?`).run(...values, id);
    },
    getRun: id => parseRun(sql("SELECT * FROM runs WHERE id = ?").get(id)),
    listRuns: (limit = 50) => sql("SELECT * FROM runs ORDER BY created_at DESC, rowid DESC LIMIT ?").all(limit).map(parseRun),
    conversation: (id, limit) => sql(`SELECT * FROM runs WHERE conversation_id = ? AND status = 'completed'
      ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(id, limit).map(parseRun).reverse(),
    completedRuns: (limit = 200) => sql(`SELECT * FROM runs WHERE status = 'completed' AND result IS NOT NULL
      ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(limit).map(parseRun),
    deleteRun(id) { const n = Number(sql("DELETE FROM runs WHERE id = ?").run(id).changes); flush(); return n; },
    clearRuns() {
      const n = Number(sql("DELETE FROM runs WHERE status NOT IN ('running', 'awaiting_user', 'awaiting_approval')").run().changes);
      flush();
      return n;
    },
    /** A restart loses in-process state, so report those runs instead of leaving them "running". */
    interruptActive() {
      return Number(sql(`UPDATE runs SET status = 'interrupted', error = 'The server stopped during this review. Ask again to restart it.',
        finished_at = ? WHERE status IN ('running', 'awaiting_user', 'awaiting_approval')`).run(now()).changes);
    },
    pruneRuns: days => Number(sql("DELETE FROM runs WHERE created_at < ?").run(now() - days * 86400000).changes),

    // ---- activity ----
    addEvent(runId, seq, type, data) {
      const at = now();
      sql("INSERT INTO events (run_id, seq, type, data, at) VALUES (?, ?, ?, ?, ?)").run(runId, seq, type, JSON.stringify(data), at);
      return { seq, type, data, at };
    },
    events: (runId, after = 0) => sql("SELECT seq, type, data, at FROM events WHERE run_id = ? AND seq > ? ORDER BY seq")
      .all(runId, after).map(row => ({ ...row, data: JSON.parse(row.data) })),
    addToolCall({ runId, tool, status, attempts, ms, error = null }) {
      sql("INSERT INTO tool_calls (run_id, tool, status, attempts, ms, error, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(runId, tool, status, attempts, ms, error, now());
    },
    recentToolCalls: (tool, limit) => sql("SELECT status, error FROM tool_calls WHERE tool = ? ORDER BY id DESC LIMIT ?").all(tool, limit),
    recentRejections: limit => sql("SELECT data FROM events WHERE type = 'verification' ORDER BY at DESC, seq DESC LIMIT ?")
      .all(limit).map(row => JSON.parse(row.data)),

    // ---- memories ----
    addMemory({ kind, content, runId = null, vector = null, vectorModel = null }) {
      const id = "mem-" + randomUUID();
      sql(`INSERT INTO memories (id, kind, content, run_id, vector, vector_model, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, kind, content, runId, vector && JSON.stringify(vector), vectorModel, now(), now());
      return store.getMemory(id);
    },
    updateMemory(id, { content, kind, vector = null, vectorModel = null }) {
      sql("UPDATE memories SET content = ?, kind = ?, vector = ?, vector_model = ?, updated_at = ? WHERE id = ?")
        .run(content, kind, vector && JSON.stringify(vector), vectorModel, now(), id);
      return store.getMemory(id);
    },
    getMemory: id => sql("SELECT * FROM memories WHERE id = ?").get(id),
    listMemories: () => sql("SELECT * FROM memories ORDER BY updated_at DESC, rowid DESC").all(),
    touchMemories(ids) {
      for (const id of ids) sql("UPDATE memories SET uses = uses + 1, last_used_at = ? WHERE id = ?").run(now(), id);
    },
    deleteMemory(id) { const n = Number(sql("DELETE FROM memories WHERE id = ?").run(id).changes); flush(); return n; },
    clearMemories() { const n = Number(sql("DELETE FROM memories").run().changes); flush(); return n; },

    // ---- saved reports (Markdown files with server-generated names) ----
    addReport({ title, runId, markdown }) {
      const id = "report-" + randomUUID();
      if (inMemory) memoryReports.set(id, markdown);
      else writeFileSync(reportPath(id), markdown, { mode: 0o600, flag: "wx" });
      sql("INSERT INTO reports (id, title, run_id, created_at) VALUES (?, ?, ?, ?)").run(id, title, runId, now());
      return store.getReport(id);
    },
    getReport: id => sql("SELECT * FROM reports WHERE id = ?").get(id),
    listReports: () => sql("SELECT * FROM reports ORDER BY created_at DESC, rowid DESC").all(),
    // The path is built only from an ID that already exists in the table.
    readReport(id) {
      if (!store.getReport(id)) return null;
      try { return inMemory ? memoryReports.get(id) ?? null : readFileSync(reportPath(id), "utf8"); }
      catch (error) { if (error.code === "ENOENT") return null; throw error; }
    },
    deleteReport(id) {
      if (!store.getReport(id)) return 0;
      if (inMemory) memoryReports.delete(id);
      else rmSync(reportPath(id), { force: true });
      return Number(sql("DELETE FROM reports WHERE id = ?").run(id).changes);
    },

    // ---- settings ----
    getSettings() {
      const saved = Object.fromEntries(sql("SELECT key, value FROM settings").all().map(row => [row.key, JSON.parse(row.value)]));
      return { ...DEFAULT_SETTINGS, ...saved };
    },
    saveSettings(changes) {
      for (const [key, value] of Object.entries(changes)) {
        if (!Object.hasOwn(DEFAULT_SETTINGS, key)) throw new Error("Unknown setting");
        sql("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
          .run(key, JSON.stringify(value));
      }
      return store.getSettings();
    },

    // ---- measurements ----
    metrics(days = 30) {
      const since = now() - days * 86400000;
      const runs = sql(`SELECT status, active_ms, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        cost_usd, model_ms, steps, rating, result, provider FROM runs WHERE created_at >= ?`).all(since);
      const finished = runs.filter(run => !ACTIVE.includes(run.status));
      const counted = finished.filter(run => run.status !== "cancelled");
      const succeeded = counted.filter(run => run.status === "completed" && JSON.parse(run.result || "{}").compiledBy !== "fallback");
      const times = finished.filter(run => run.status === "completed").map(run => run.active_ms).sort((a, b) => a - b);
      const percentile = p => times.length ? times[Math.min(times.length - 1, Math.ceil(p * times.length) - 1)] : null;
      const sum = field => runs.reduce((total, run) => total + (run[field] || 0), 0);
      const modelRequests = runs.filter(run => run.provider === "claude").reduce((total, run) => total + run.steps, 0);
      return {
        days, runs: runs.length, finished: counted.length, succeeded: succeeded.length,
        successRate: counted.length ? succeeded.length / counted.length : null,
        byStatus: Object.fromEntries([...new Set(runs.map(run => run.status))].sort()
          .map(status => [status, runs.filter(run => run.status === status).length])),
        latencyMs: { p50: percentile(.5), p95: percentile(.95) },
        model: { requests: modelRequests, averageMs: modelRequests ? Math.round(sum("model_ms") / modelRequests) : null },
        tokens: { input: sum("input_tokens"), output: sum("output_tokens"),
          cacheRead: sum("cache_read_tokens"), cacheWrite: sum("cache_write_tokens") },
        estimatedCostUsd: runs.some(run => run.cost_usd !== null) ? sum("cost_usd") : null,
        ratings: { up: runs.filter(run => run.rating === "up").length, down: runs.filter(run => run.rating === "down").length },
        tools: sql(`SELECT tool, COUNT(*) AS calls, SUM(status = 'error') AS errors, SUM(attempts - 1) AS retries,
          ROUND(AVG(ms)) AS averageMs FROM tool_calls WHERE at >= ? GROUP BY tool ORDER BY calls DESC, tool`).all(since),
        recentErrors: sql(`SELECT tool, error, at FROM tool_calls WHERE status = 'error' AND at >= ? ORDER BY id DESC LIMIT 10`).all(since)
      };
    },
    close() { db.close(); }
  };
  return store;
}
