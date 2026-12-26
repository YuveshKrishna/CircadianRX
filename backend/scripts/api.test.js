import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { list, service, sleep } from "./helpers.js";

/** fetch cannot set Host or Origin freely, so forged headers go through node:http. */
const raw = (base, { method = "GET", path = "/api/status", headers = {}, body }) => new Promise((resolve, reject) => {
  const request = httpRequest(base + path, { method, headers }, response => { response.resume(); resolve(response.statusCode); });
  request.on("error", reject).end(body);
});

async function events(base, id) {
  const response = await fetch(`${base}/api/runs/${id}/events`);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  return [...(await response.text()).matchAll(/^data: (\{"seq".*)$/gm)].map(match => JSON.parse(match[1]));
}

test("the original health check and page are served, with a policy that fits the page", async t => {
  const { base, call } = await service(t);
  assert.deepEqual((await call("GET", "/health")).data, { status: "ok" });
  const page = await fetch(base + "/");
  assert.match(await page.text(), /Medication review/);
  assert.match(page.headers.get("content-security-policy"), /script-src 'self' 'sha256-/);
  assert.equal((await fetch(base + "/agent.js")).status, 200);
  for (const path of ["/../backend/package.json", "/%2e%2e/backend/.env", "/.env"]) assert.notEqual(await raw(base, { path }), 200, path);
});

test("a review runs over HTTP with streaming, history, feedback, report and deletion", async t => {
  const { base, call } = await service(t);
  const started = await call("POST", "/runs", { question: "Prepare questions for my pharmacist", medications: list, sleep });
  assert.equal(started.status, 202);
  const { id } = started.data;
  const stream = await events(base, id);
  assert.deepEqual(stream.map(event => event.seq), stream.map((_event, i) => i + 1), "every event arrives once, in order");
  assert.equal(stream.at(-1).data.status, "completed");
  const resumed = await fetch(`${base}/api/runs/${id}/events`, { headers: { "Last-Event-ID": String(stream.length - 1) } });
  assert.equal((await resumed.text()).match(/"seq"/g).length, 1);

  const detail = (await call("GET", "/runs/" + id)).data;
  assert.equal(detail.result.type, "review");
  assert.equal((await call("POST", `/runs/${id}/feedback`, { rating: "down", note: "Put the questions first." })).data.remembered, true);
  assert.equal((await call("GET", "/memories")).data.memories[0].kind, "lesson");
  const report = await call("POST", `/runs/${id}/report`, { title: "May visit" });
  assert.equal(report.status, 201);
  const file = await call("GET", "/reports/" + report.data.id);
  assert.match(file.headers.get("content-disposition"), /attachment/);
  assert.match(file.data, /^# May visit/);
  const metrics = (await call("GET", "/metrics")).data;
  assert.deepEqual([metrics.runs, metrics.successRate, metrics.ratings.down], [1, 1, 1]);

  assert.equal((await call("DELETE", "/runs/" + id)).status, 200);
  assert.equal((await call("GET", "/runs/" + id)).status, 404);
  assert.equal((await call("DELETE", "/reports/" + report.data.id)).status, 200);
  assert.equal((await call("GET", "/reports/" + report.data.id)).status, 404);
});

test("invalid input is refused with a clear message", async t => {
  const { call, base } = await service(t);
  const run = body => call("POST", "/runs", { question: "Check interactions", ...body });
  for (const [body, status] of [[{ question: " " }, 400], [{ question: "x".repeat(801) }, 400], [{ medications: [{ name: "x".repeat(121) }] }, 400],
    [{ medications: Array(41).fill({ name: "a" }) }, 400], [{ sleep: { start: 7, end: 7 } }, 400], [{ sleep: { start: 24, end: 7 } }, 400], [{ extra: 1 }, 400],
    [{ image: { mediaType: "image/svg+xml", data: "AAAA" } }, 400], [{ image: { mediaType: "image/png", data: "/9j/4AAQ" } }, 400],
    [{ image: { mediaType: "image/png", data: "iVBORw0KGgo=" } }, 400]]) {
    const response = await run(body);
    assert.equal(response.status, status, JSON.stringify(body).slice(0, 80));
    assert.equal(typeof response.data.error, "string");
  }
  assert.equal(await raw(base, { method: "POST", path: "/api/runs", headers: { "Content-Type": "application/json" }, body: "{bad" }), 400);
  assert.equal((await call("PUT", "/settings", { memory: "auto" })).status, 400);
  assert.equal((await call("POST", "/memories", { kind: "fact", content: "x".repeat(301) })).status, 400);
  assert.equal((await call("POST", "/runs/none/reply", { requestId: "r", answer: "a" })).status, 409);
  assert.equal((await call("GET", "/nothing")).status, 404);
  assert.equal((await run({})).status, 202);
});

test("other sites cannot reach the server through the browser", async t => {
  const { base } = await service(t);
  const post = headers => raw(base, { method: "DELETE", path: "/api/memories", headers });
  assert.equal(await raw(base, { headers: { Host: "evil.example" } }), 403);
  assert.equal(await post({ Origin: "https://evil.example" }), 403);
  assert.equal(await post({ Origin: "null" }), 403);
  assert.equal(await post({ "Sec-Fetch-Site": "cross-site" }), 403);
  assert.equal(await post({ Origin: base, "Sec-Fetch-Site": "same-origin" }), 200);
});

test("an access token protects every route except health, status and sign-in", async t => {
  const token = "correct-horse-battery";
  const { call } = await service(t, { env: { ACCESS_TOKEN: token } });
  assert.deepEqual((await call("GET", "/status")).data, { signedIn: false, tokenRequired: true });
  assert.equal((await call("GET", "/health")).status, 200);
  for (const path of ["/runs", "/memories", "/reports", "/settings", "/metrics"]) assert.equal((await call("GET", path)).status, 401, path);
  assert.equal((await call("POST", "/runs", { question: "Hi" })).status, 401);
  assert.equal((await call("POST", "/session", { token: "wrong" })).status, 401);
  const signed = await call("POST", "/session", { token });
  const cookie = signed.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.ok(!cookie.includes(token));
  const headers = { Cookie: cookie.split(";")[0] };
  assert.equal((await call("GET", "/runs", undefined, headers)).status, 200);
  await call("DELETE", "/session", undefined, headers);
  assert.equal((await call("GET", "/runs", undefined, headers)).status, 401);
  for (let i = 0; i < 8; i++) await call("POST", "/session", { token: "wrong" });
  assert.equal((await call("POST", "/session", { token })).status, 429, "guessing is limited");
});

test("review limits protect the server", async t => {
  const waiting = { name: "claude", model: "m", next: ({ signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason))) };
  const { call } = await service(t, { provider: waiting, env: { MAX_ACTIVE_RUNS: "1", MAX_RUNS_PER_HOUR: "3" } });
  const first = await call("POST", "/runs", { question: "One" });
  assert.equal((await call("POST", "/runs", { question: "Two" })).status, 429);
  assert.equal((await call("DELETE", "/runs/" + first.data.id)).status, 409);
  assert.equal((await call("POST", `/runs/${first.data.id}/cancel`)).status, 200);
  assert.equal((await call("GET", "/runs/" + first.data.id)).data.status, "cancelled");
  assert.equal((await call("POST", "/runs", { question: "Three" })).status, 202);
  assert.match((await call("POST", "/runs", { question: "Four" })).data.error, /hourly/);
});
