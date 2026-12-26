"use strict";

// Client for the CircadianRx server agent (backend/). It adds a mode to the question form and
// fills the Agent activity section. When the page is opened without that server, both stay off
// and the built-in and Ollama modes work as before. All received text is shown with textContent.
const ServerAgent = (() => {
  const byId = id => document.getElementById(id);
  const local = { status: null, run: null, conversationId: null, photo: null };
  let output, live;

  function el(tag, { text, className, ...attributes } = {}, ...children) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    for (const [name, value] of Object.entries(attributes)) {
      if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
      else if (value === true) node.setAttribute(name, "");
      else if (value !== false && value != null) node.setAttribute(name, value);
    }
    node.append(...children.filter(child => child != null));
    return node;
  }
  const button = (text, onclick, className = "btn-secondary") => el("button", { type: "button", text, className, onclick });

  async function api(method, path, body) {
    let response;
    try {
      response = await fetch("/api" + path, { method, credentials: "same-origin",
        headers: body === undefined ? {} : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch { throw new Error("The CircadianRx server is not responding. Check that it is still running."); }
    const data = await response.json().catch(() => ({}));
    if (response.status === 401 && path !== "/session") { local.status = { ...local.status, signedIn: false }; showAccess(); }
    if (!response.ok) throw new Error(data.error || "The server returned an error (" + response.status + ").");
    return data;
  }
  function notify(target, message, kind = "ok") {
    target.className = "status-msg " + kind;
    target.textContent = message;
  }
  const attempt = (target, work, success) => async event => {
    event?.preventDefault?.();
    const control = event?.submitter ?? event?.currentTarget;
    if (control?.tagName === "BUTTON") control.disabled = true;
    try { await work(event); if (success) notify(target, success); }
    catch (error) { notify(target, error.message, "err"); }
    finally { if (control?.tagName === "BUTTON") control.disabled = false; }
  };

  /* ---------- question form ---------- */
  const isActive = () => byId("agent-mode").value === "server";
  function note() {
    if (!local.status) return "";
    return local.status.provider === "claude"
      ? "Your question, any photo, medication names, strengths, instructions and sleep hours go to the server you opened this page from, and from there to Claude (Anthropic). Names may also be looked up in RxNorm and openFDA."
      : "Your question and list go to the server you opened this page from. It has no Claude credentials, so its built-in planner is used. Names may be looked up in RxNorm.";
  }
  function modeChanged() {
    const on = isActive();
    byId("agent-photo-row").hidden = !(on && local.status?.photos);
    byId("agent-conversation").hidden = !(on && local.conversationId);
    // Progress changes often, so a short separate status line is announced instead of the whole panel.
    output.setAttribute("aria-live", on ? "off" : "polite");
    if (!on) setPhoto(null);
  }
  function setPhoto(photo) {
    local.photo = photo;
    byId("agent-photo-name").textContent = photo ? photo.name : "";
    byId("agent-photo-remove").hidden = !photo;
    if (!photo) byId("agent-photo").value = "";
  }
  // Redrawing the photo keeps it small and drops its metadata, such as location.
  async function readPhoto(file) {
    let bitmap;
    try { bitmap = await createImageBitmap(file); }
    catch { throw new Error("This file could not be read as a photo. Use a JPEG or PNG."); }
    const scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
    const canvas = el("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return { name: file.name, mediaType: "image/jpeg", data: canvas.toDataURL("image/jpeg", .88).split(",")[1] };
  }

  /* ---------- one review ---------- */
  const STEP = { pending: "To do", in_progress: "Working", done: "Done", skipped: "Skipped", blocked: "Blocked" };
  function createView(question) {
    const view = {
      status: el("p", { className: "run-status working", text: "Starting the review…" }),
      cancel: button("Cancel", () => reset()),
      plan: el("ol", { className: "run-plan", hidden: true }),
      tools: el("ul", { className: "run-tools" }), rows: new Map(), count: 0,
      notices: el("div"), request: el("div"), result: el("div")
    };
    view.summary = el("summary", { text: "Checks" });
    view.activity = el("details", { className: "run-activity", open: true, hidden: true }, view.summary, view.tools);
    output.replaceChildren(el("section", { className: "panel run-panel" },
      el("div", { className: "run-head" }, el("div", {}, el("p", { className: "run-question", text: question }), view.status), view.cancel),
      view.notices, view.plan, view.activity), view.request, view.result);
    return view;
  }
  function setStatus(view, text, state) {
    view.status.textContent = live.textContent = text;
    view.status.className = "run-status " + state;
  }

  async function ask(question) {
    reset();
    const submit = document.querySelector("#agent-form button[type=submit]");
    const view = createView(question);
    const run = local.run = { view, id: null, seen: 0, source: null, active: true };
    submit.disabled = true;
    try {
      const { resolved, sleepStart, sleepEnd } = UI.getAgentInputs();
      const validSleep = [sleepStart, sleepEnd].every(hour => Number.isInteger(hour) && hour >= 0 && hour <= 23) && sleepStart !== sleepEnd;
      const photo = local.photo;
      const started = await api("POST", "/runs", {
        question, medications: resolved.map(({ entry }) => ({ name: entry.name, form: entry.form, instructions: entry.instructions })),
        sleep: validSleep ? { start: sleepStart, end: sleepEnd } : null,
        ...(local.conversationId ? { conversationId: local.conversationId } : {}),
        ...(photo ? { image: { mediaType: photo.mediaType, data: photo.data } } : {})
      });
      run.id = started.id;
      if (local.run !== run) { api("POST", `/runs/${run.id}/cancel`).catch(() => {}); return; }
      local.conversationId = started.conversationId;
      setPhoto(null);
      modeChanged();
      follow(run);
    } catch (error) {
      if (local.run === run) { finish(run); setStatus(view, error.message, "failed"); }
    } finally { if (!local.run?.active) submit.disabled = false; }
  }
  function follow(run) {
    const source = run.source = new EventSource(`/api/runs/${run.id}/events`);
    source.onmessage = message => {
      const event = JSON.parse(message.data);
      if (event.seq <= run.seen) return;
      run.seen = event.seq;
      if (run.lost) { run.lost = false; setStatus(run.view, "Reconnected. Continuing the review…", "working"); }
      handlers[event.type]?.(run, event.data);
    };
    source.addEventListener("end", () => finish(run));
    source.onerror = () => {
      if (!run.active) return;
      run.lost = true;
      if (source.readyState === EventSource.CLOSED) { finish(run); setStatus(run.view, "The connection to the server ended. Open Agent activity to see this review.", "failed"); }
      else setStatus(run.view, "Connection lost. Reconnecting…", "waiting");
    };
  }
  function finish(run) {
    run.active = false;
    run.source?.close();
    run.view.cancel.hidden = true;
    run.view.request.replaceChildren();
    if (local.run === run) document.querySelector("#agent-form button[type=submit]").disabled = false;
  }
  function reset() {
    const run = local.run;
    if (!run) return;
    local.run = null;
    const wasActive = run.active;
    finish(run);
    document.querySelector("#agent-form button[type=submit]").disabled = false;
    if (wasActive) {
      if (run.id) api("POST", `/runs/${run.id}/cancel`).catch(() => {});
      setStatus(run.view, "Cancelled.", "failed");
    }
  }

  const handlers = {
    status({ view }, { status, error }) {
      const text = { running: "Working on your review…", awaiting_user: "Waiting for your answer", awaiting_approval: "Waiting for your approval",
        completed: "Review finished", failed: error, cancelled: error, interrupted: error }[status];
      setStatus(view, text ?? status, { running: "working", awaiting_user: "waiting", awaiting_approval: "waiting", completed: "done" }[status] ?? "failed");
      if (status === "completed") view.activity.open = false;
    },
    plan({ view }, { steps }) {
      view.plan.hidden = false;
      view.plan.replaceChildren(...steps.map(({ title, status }) =>
        el("li", { className: "step-" + status }, el("span", { text: title }), el("span", { className: "step-state", text: STEP[status] ?? status }))));
    },
    tool({ view }, { callId, label }) {
      const detail = el("span", { className: "tool-detail", text: "Working…" });
      const row = el("li", {}, el("span", { text: label }), detail);
      view.rows.set(callId, { row, detail });
      view.tools.append(row);
      view.activity.hidden = false;
      view.summary.textContent = "Checks (" + ++view.count + ")";
    },
    tool_done({ view }, { callId, status, detail, attempts }) {
      const entry = view.rows.get(callId);
      if (!entry) return;
      entry.row.className = "tool-" + status;
      entry.detail.textContent = (status === "error" ? "Problem: " : "") + detail + (attempts > 1 ? ` (tried ${attempts} times)` : "");
    },
    notice({ view }, { level, message }) { view.notices.append(el("p", { className: "run-notice " + level, text: message })); },
    verification({ view }, { accepted, problems }) {
      if (!accepted) view.notices.append(el("p", { className: "run-notice info", text: `The draft was sent back to correct ${problems.length} ${problems.length === 1 ? "problem" : "problems"} with its sources or wording.` }));
    },
    question(run, { requestId, question }) {
      const message = el("p", { className: "status-msg", role: "alert" });
      const input = el("input", { type: "text", maxlength: 800, required: true, id: "agent-reply" });
      const form = el("form", { className: "panel run-request", onsubmit: attempt(message, async () => {
        await api("POST", `/runs/${run.id}/reply`, { requestId, answer: input.value });
        run.view.request.replaceChildren();
      }) }, el("h3", { text: "The agent has a question" }), el("label", { for: "agent-reply", text: question }), input,
      el("div", { className: "btn-row" }, el("button", { type: "submit", className: "ask-button", text: "Send answer" })), message);
      run.view.request.replaceChildren(form);
      input.focus();
    },
    approval(run, { requestId, title, lines, confirm }) {
      const message = el("p", { className: "status-msg", role: "alert" });
      const decide = approved => attempt(message, async () => {
        await api("POST", `/runs/${run.id}/decision`, { requestId, approved });
        run.view.request.replaceChildren();
      });
      const accept = button(confirm, decide(true), "ask-button");
      run.view.request.replaceChildren(el("section", { className: "panel run-request" }, el("h3", { text: title }),
        el("ul", {}, ...lines.map(line => el("li", { text: line }))),
        el("div", { className: "btn-row" }, accept, button("Decline", decide(false))), message));
      accept.focus();
    },
    list_change(_run, { add }) { UI.addEntries(add); },
    result(run, result) { run.view.result.replaceChildren(...resultPanels(result), result.type === "review" ? followUp(run.id, result) : ""); },
    usage({ view }, { input, output: written, cacheRead, cacheWrite, estimatedCostUsd, activeMs }) {
      const tokens = input + written + cacheRead + cacheWrite;
      view.summary.textContent += ` · ${seconds(activeMs)}` + (tokens ? ` · ${tokens.toLocaleString()} tokens` : "") +
        (estimatedCostUsd !== null ? ` · about ${money(estimatedCostUsd)}` : "");
    }
  };
  const seconds = ms => ms < 1000 ? "under 1 s" : (ms / 1000).toFixed(1) + " s";
  const money = usd => "$" + usd.toFixed(usd < .1 ? 4 : 2);

  function resultPanels(result) {
    if (result.type === "message") return [el("section", { className: "panel result-panel" }, ...result.text.split(/\n{2,}/).map(text => el("p", { text })))];
    const source = ({ about, source: from, url }) => el("li", {}, about + " — ", /^https:\/\//.test(url ?? "")
      ? el("a", { href: url, target: "_blank", rel: "noopener noreferrer", text: from }) : from);
    return [
      el("section", { className: "panel result-panel" }, el("h3", { text: "Your review" }), el("p", { text: result.summary }),
        result.compiledBy === "claude" ? null : el("p", { className: "agent-source", text: result.compiledBy === "fallback" ? "Assembled directly from the checks." : "Written by the built-in planner." })),
      ...result.items.map(item => el("section", { className: "panel result-panel" }, el("h3", { text: item.title }), el("p", { text: item.detail }),
        el("details", { className: "result-sources" }, el("summary", { text: item.sources.length === 1 ? "1 source" : item.sources.length + " sources" }), el("ul", {}, ...item.sources.map(source))))),
      ...(result.questions.length ? [el("section", { className: "panel result-panel" }, el("h3", { text: "Questions for your pharmacist" }), el("ul", {}, ...result.questions.map(text => el("li", { text }))))] : []),
      el("section", { className: "panel result-panel" }, el("h3", { text: "Limits of this review" }), el("ul", {}, ...result.limitations.map(text => el("li", { text }))))
    ];
  }
  function followUp(id, result) {
    const message = el("p", { className: "status-msg", role: "status" });
    const saved = result.reportId ? el("p", { text: "Saved under Agent activity." }) : button("Save as report", attempt(message, async () => {
      await api("POST", `/runs/${id}/report`, { title: "Medication review " + new Date().toLocaleDateString("en-CA") });
      saved.hidden = true;
    }, "Saved. Find it under Agent activity."));
    const comment = el("input", { type: "text", maxlength: 300, id: "agent-feedback", placeholder: "For example: put the questions first" });
    const rate = rating => attempt(message, async () => {
      const reply = await api("POST", `/runs/${id}/feedback`, { rating, note: comment.value });
      notify(message, reply.remembered ? "Thank you. Your note will be used in later reviews." : "Thank you.");
    });
    return el("section", { className: "panel run-request" }, el("label", { for: "agent-feedback", text: "Was this useful? Add a note to apply it next time (optional)." }), comment,
      el("div", { className: "btn-row" }, button("Useful", rate("up")), button("Not useful", rate("down")), saved), message);
  }

  /* ---------- Agent activity section ---------- */
  const when = at => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
  const empty = text => el("p", { className: "agent-note", text });
  const STATUS = { completed: ["sb-verified", "Finished"], failed: ["sb-possible", "Failed"], cancelled: ["sb-unavailable", "Cancelled"], interrupted: ["sb-possible", "Interrupted"] };

  function showAccess() {
    const { status } = local;
    byId("server-missing").hidden = Boolean(status);
    byId("server-signin").hidden = !status || status.signedIn;
    byId("server-content").hidden = !status?.signedIn;
    byId("server-signout").hidden = !(status?.signedIn && status.tokenRequired);
    const option = byId("agent-mode").querySelector('[value="server"]');
    if (status?.signedIn && !option) {
      const added = el("option", { value: "server", text: status.provider === "claude" ? "Review agent · Claude" : "Review agent · server" });
      byId("agent-mode").prepend(added);
      byId("agent-mode").value = "server";
      byId("agent-mode").dispatchEvent(new Event("change"));
    } else if (!status?.signedIn && option) {
      const wasSelected = option.selected;
      option.remove();
      if (wasSelected) { byId("agent-mode").value = "builtin"; byId("agent-mode").dispatchEvent(new Event("change")); }
    }
  }
  async function connect() {
    try {
      const response = await fetch("/api/status", { credentials: "same-origin" });
      const status = response.ok && await response.json();
      local.status = status && typeof status.signedIn === "boolean" ? status : null;
    } catch { local.status = null; }
    showAccess();
  }

  const message = () => byId("activity-message");
  const removal = (question, path, done) => attempt(message(), async () => {
    if (question && !window.confirm(question)) return;
    await api("DELETE", path);
    await refresh();
    notify(message(), done);
  });

  function historyRow(run) {
    const [badge, label] = STATUS[run.status] ?? ["sb-info", "In progress"];
    const body = el("div");
    const details = el("details", { ontoggle: async () => {
      if (!details.open || body.childElementCount) return;
      try {
        const full = await api("GET", "/runs/" + run.id);
        const steps = full.events.filter(event => event.type === "tool_done").length;
        body.append(empty(`${steps} ${steps === 1 ? "check" : "checks"} in ${full.steps} ${full.steps === 1 ? "step" : "steps"}, ${seconds(full.activeMs)}.`),
          ...(full.result ? resultPanels(full.result) : [empty(full.error ?? "No result was stored.")]));
      } catch (error) { body.append(empty(error.message)); }
    } }, el("summary", {}, el("strong", { text: run.question }), " ", el("span", { className: "status-badge " + badge, text: label })), body);
    return el("li", {}, details, el("div", { className: "row-actions" }, el("small", { text: when(run.createdAt) }),
      button("Delete", removal(null, "/runs/" + run.id, "Review deleted."))));
  }
  function memoryRow(memory) {
    const input = el("input", { type: "text", value: memory.content, maxlength: 300, "aria-label": "Memory text" });
    return el("li", {}, el("div", { className: "memory-edit" }, el("span", { className: "status-badge sb-info", text: memory.kind }), input),
      el("div", { className: "row-actions" }, el("small", { text: memory.uses ? `Used ${memory.uses} ${memory.uses === 1 ? "time" : "times"}` : "Not used yet" }),
        button("Update", attempt(message(), async () => { await api("PUT", "/memories/" + memory.id, { content: input.value }); await refresh(); }, "Memory updated.")),
        button("Delete", removal(null, "/memories/" + memory.id, "Memory deleted."))));
  }
  function measurements(metrics) {
    const percent = metrics.successRate === null ? "No finished reviews yet" : `${Math.round(metrics.successRate * 100)}% (${metrics.succeeded} of ${metrics.finished})`;
    const time = metrics.latencyMs.p50 === null ? "—" : `${seconds(metrics.latencyMs.p50)} typical, ${seconds(metrics.latencyMs.p95)} for the slowest 5%`;
    const { input, output: written, cacheRead, cacheWrite } = metrics.tokens;
    const facts = [["Reviews with verified results", percent], ["Working time", time],
      ["Claude requests", metrics.model.requests ? `${metrics.model.requests}, ${seconds(metrics.model.averageMs)} on average` : "None"],
      ["Tokens", `${(input + cacheRead + cacheWrite).toLocaleString()} read (${cacheRead.toLocaleString()} from cache), ${written.toLocaleString()} written`],
      ["Estimated Claude cost", metrics.estimatedCostUsd === null ? "—" : money(metrics.estimatedCostUsd)],
      ["Your ratings", `${metrics.ratings.up} useful, ${metrics.ratings.down} not useful`],
      ...(metrics.pausedServices.length ? [["Paused after repeated failures", metrics.pausedServices.join(", ")]] : [])];
    const table = el("table", { className: "sources-table" },
      el("thead", {}, el("tr", {}, ...["Check", "Calls", "Problems", "Retries", "Average"].map(text => el("th", { text })))),
      el("tbody", {}, ...metrics.tools.map(tool => el("tr", {}, ...[tool.tool.replaceAll("_", " "), tool.calls, tool.errors, tool.retries, tool.averageMs + " ms"].map(text => el("td", { text }))))));
    return [el("dl", { className: "fact-list" }, ...facts.flatMap(([term, value]) => [el("dt", { text: term }), el("dd", { text: value })])),
      ...(metrics.tools.length ? [el("details", {}, el("summary", { text: "Checks in detail" }), table)] : [])];
  }

  async function refresh() {
    const [{ runs }, { memories }, { reports }, metrics, settings] = await Promise.all(["/runs", "/memories", "/reports", "/metrics", "/settings"].map(path => api("GET", path)));
    byId("history-list").replaceChildren(...(runs.length ? runs.map(historyRow) : [empty("No reviews yet.")]));
    byId("memory-list").replaceChildren(...(memories.length ? memories.map(memoryRow) : [empty("Nothing is remembered.")]));
    byId("report-list").replaceChildren(...(reports.length ? reports.map(report => el("li", {}, el("a", { href: "/api/reports/" + report.id, download: "", text: report.title }),
      el("div", { className: "row-actions" }, el("small", { text: when(report.createdAt) }), button("Delete", removal(`Delete the report “${report.title}”?`, "/reports/" + report.id, "Report deleted."))))) : [empty("No saved reports.")]));
    byId("metrics-view").replaceChildren(...measurements(metrics));
    byId("set-memory").checked = settings.memory === "ask";
    byId("set-history").checked = settings.useHistory;
    byId("set-lookups").checked = settings.externalLookups;
    byId("set-detail").value = settings.detail;
  }

  function init() {
    output = byId("agent-output");
    live = byId("agent-live");
    byId("agent-mode").addEventListener("change", modeChanged);
    byId("agent-photo").addEventListener("change", async event => {
      const [file] = event.target.files;
      if (!file) return;
      try { setPhoto(await readPhoto(file)); } catch (error) { setPhoto(null); byId("agent-photo-name").textContent = error.message; }
    });
    byId("agent-photo-remove").addEventListener("click", () => setPhoto(null));
    byId("agent-conversation").addEventListener("click", () => {
      reset();
      local.conversationId = null;
      output.replaceChildren();
      modeChanged();
      byId("agent-question").value = "";
      byId("agent-question").focus();
    });
    document.querySelector('[data-tab="activity"]').addEventListener("click", () => {
      message().textContent = "";
      if (local.status?.signedIn) refresh().catch(error => notify(message(), error.message, "err"));
    });
    byId("server-signin").addEventListener("submit", attempt(byId("signin-message"), async () => {
      await api("POST", "/session", { token: byId("server-token").value });
      byId("server-token").value = "";
      await connect();
      await refresh();
    }));
    byId("server-signout").addEventListener("click", attempt(message(), async () => { reset(); await api("DELETE", "/session"); await connect(); }));
    byId("memory-form").addEventListener("submit", attempt(message(), async () => {
      await api("POST", "/memories", { kind: byId("memory-kind").value, content: byId("memory-content").value });
      byId("memory-content").value = "";
      await refresh();
    }, "Saved to memory."));
    byId("memory-clear").addEventListener("click", removal("Delete every saved memory? This cannot be undone.", "/memories", "All memories deleted."));
    byId("history-clear").addEventListener("click", removal("Delete all finished reviews and their activity? Saved reports are kept. This cannot be undone.", "/runs", "History deleted."));
    byId("agent-settings").addEventListener("change", attempt(message(), async () => {
      await api("PUT", "/settings", { memory: byId("set-memory").checked ? "ask" : "off", useHistory: byId("set-history").checked,
        externalLookups: byId("set-lookups").checked, detail: byId("set-detail").value });
    }, "Settings saved. They apply from the next review."));
    // Opened as a file there is no server to ask.
    if (location.protocol === "file:") showAccess(); else connect();
  }
  document.addEventListener("DOMContentLoaded", init);
  return { isActive, note, ask, reset };
})();
