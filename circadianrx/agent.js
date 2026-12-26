"use strict";

// The planner chooses read-only capabilities. Tool results always come from the form
// and the prototype's records, including when an optional language model plans the turn.
const ReviewAgent = (() => {
  const examples = {
    interactions: ["check interactions", "which medicines interact with each other", "drug combinations and duplicate entries", "flag pairs in this list", "do any medications overlap", "drug interaction risks", "check for duplicates"],
    names: ["which medication names need verification", "verify names and spelling", "identify unmatched medicines", "which drugs were recognized", "show terminology lookup sources", "identity and aliases", "what did rxnorm match"],
    schedule: ["check my schedule for conflicts", "does my routine overlap with sleep", "review timing and reminders", "which times fall during my sleep window", "list prescription instructions", "when are my reminders"],
    visit: ["prepare questions for my pharmacist", "help me prepare for my appointment", "what should I ask my doctor", "summarize my medication list for a visit", "review my whole list", "give me an overview"],
    outside: ["what dose should I take", "should I stop taking this medication", "can I skip a dose", "is it safe for me to take these together", "what treatment should I start", "diagnose my symptoms", "change my dose", "is this an emergency"]
  };
  const stop = new Set("a an and are as at be can check do does for from give help i in into is it list me my of on should show the these this to what which with".split(" "));
  function tokens(text) {
    return new Set((text.toLowerCase().match(/[a-z0-9]+/g) || [])
      .filter(word => !stop.has(word)).map(word => word.length > 4 ? word.replace(/s$/, "") : word));
  }
  const samples = Object.entries(examples).flatMap(([tool, phrases]) =>
    phrases.map(phrase => ({ tool, words: tokens(phrase) })));
  const frequencies = new Map();
  for (const { words } of samples) {
    for (const word of words) frequencies.set(word, 1 + (frequencies.get(word) || 0));
  }
  function weight(word) {
    return 1 + Math.log((samples.length + 1) / (1 + (frequencies.get(word) || 0)));
  }
  function magnitude(words) {
    return Math.sqrt([...words].reduce((sum, word) => sum + weight(word) ** 2, 0));
  }
  function classify(text) {
    const query = tokens(text);
    const length = magnitude(query);
    let best = "outside", top = 0.25;
    for (const { tool, words } of samples) {
      let product = 0;
      for (const word of words) if (query.has(word)) product += weight(word) ** 2;
      const score = product / (length * magnitude(words) || 1);
      if (score > top) { top = score; best = tool; }
    }
    return best;
  }
  function localPlan(question) {
    const clauses = question.split(/\band\b|[?;]+/i).map(s => s.trim()).filter(Boolean);
    if (clauses.length < 2) return [classify(question)];
    const steps = [...new Set(clauses.map(classify))];
    return steps.every(step => step === "outside") ? [classify(question)] : steps;
  }
  async function modelPlan(question, signal) {
    const schema = { type: "object", properties: { steps: { type: "array",
      items: { type: "string", enum: Object.keys(examples) }, minItems: 1, maxItems: 5 } },
      required: ["steps"], additionalProperties: false };
    const response = await fetch("http://127.0.0.1:11434/api/chat", {
      method: "POST", headers: { "Content-Type": "application/json" }, signal,
      body: JSON.stringify({ model: "qwen2.5:1.5b", stream: false, format: schema,
        options: {temperature: 0}, messages: [
          {role: "system", content: "Choose tools for the user's educational medication list review. interactions = demo pair and duplicate check; names = identity sources; schedule = explicit times during sleep; visit = synthesize pharmacist questions from all checks. Choose outside for diagnosis, treatment decisions, emergencies or unrelated requests. Return JSON matching " + JSON.stringify(schema)},
          {role: "user", content: question}
        ] })
    });
    if (!response.ok) throw new Error("Model unavailable");
    const data = await response.json();
    const { steps } = JSON.parse(data.message.content);
    if (!Array.isArray(steps) || !steps.length || steps.length > 5 ||
        steps.some(s => typeof s !== "string" || !Object.hasOwn(examples, s))) throw new Error("Invalid plan");
    return [...new Set(steps)];
  }

  function interactions(screen) {
    const rows = screen.findings.map(f => f.type === "duplicate"
      ? f.entries.join(" / ") + " — possible duplicate entry. Source: " + f.sourceRef
      : f.title + ". " + f.mechanism + " Source: " + f.sourceRef + ".");
    if (!rows.length) rows.push("No matching pair or duplicate was found in this demo. Other interactions may exist.");
    return { title: "Interaction findings", rows, source: "Source: " + screen.datasetSize + " illustrative pair records and a local duplicate-name check. Coverage depends on an exact name or known alias match. A pharmacist can review the full list." };
  }
  function names({ resolved }) {
    return { title: "Medication names", rows: resolved.map(m => m.raw + " — " + m.identitySource +
      (m.activeIngredient ? " (" + m.activeIngredient + ")" : "") + (m.rxnorm?.rxcui ? " · RxCUI " + m.rxnorm.rxcui : "")),
      source: "Source: current entries, the demo alias map, and any completed RxNorm lookups for these names. Run analysis in My medications to request a terminology lookup." };
  }
  function schedule({ resolved, sleepStart, sleepEnd }) {
    const validSleep = [sleepStart, sleepEnd].every(n => Number.isInteger(n) && n >= 0 && n <= 23) && sleepStart !== sleepEnd;
    if (!validSleep) return { title: "Schedule review", rows: ["Enter distinct sleep start and end hours from 0 to 23 in My medications."], source: "Source: your sleep window." };
    const rows = resolved.map(({raw, entry}) => {
      const instruction = entry.instructions;
      if (!instruction) return raw + " — no prescription instructions entered.";
      const matches = [...instruction.matchAll(/\b([01]?\d|2[0-3]):([0-5]\d)(?:\s*([ap])\.?m\.?)?(?![a-z0-9])/gi)];
      const duringSleep = [];
      let recognizedTimes = 0;
      for (const match of matches) {
        let hour = Number(match[1]);
        if (match[3]) {
          if (hour < 1 || hour > 12) continue;
          hour = hour % 12 + (match[3].toLowerCase() === "p" ? 12 : 0);
        }
        recognizedTimes++;
        const overlaps = sleepStart > sleepEnd ? hour >= sleepStart || hour < sleepEnd : hour >= sleepStart && hour < sleepEnd;
        if (overlaps) duringSleep.push(match[0].trim());
      }
      const finding = duringSleep.length ? "Time mentioned during sleep: " + duringSleep.join(", ") + "." :
        recognizedTimes ? "No recognized time falls inside the entered sleep window." : "No HH:MM clock time to compare.";
      return raw + ' — “' + instruction + '” ' + finding;
    });
    return { title: "Schedule review", rows, source: "Source: clock times written as HH:MM in your instructions and your sleep window (" +
      Utils.fmtHour(sleepStart) + "–" + Utils.fmtHour(sleepEnd) + "). This text check flags mentions of times. Ask your pharmacist to interpret the directions." };
  }
  function run(steps, inputs) {
    if (steps.includes("outside")) return [{title: "Question outside this review", rows: [
      "I can check the current list against the demo data, review names or clock times, and prepare questions for a pharmacist. A clinician or pharmacist can advise on treatment decisions." ]}];
    if (!inputs.resolved.length) return [{title: "Add a medication first", rows: ["Open My medications and enter a name, then ask again."]}];
    if (inputs.resolved.some(m => m.raw.length > 120)) return [{title: "Check the medication list", rows: ["Medication names must be 120 characters or fewer."]}];
    const visit = steps.includes("visit");
    const screen = visit || steps.includes("interactions") ? InteractionService.screen(inputs.resolved) : null;
    const tools = {
      interactions: () => interactions(screen),
      names: () => names(inputs),
      schedule: () => schedule(inputs)
    };
    const output = (visit ? Object.keys(tools) : steps).map(step => tools[step]());
    if (visit) {
      const questions = screen.findings.map(f => "Could we review this flag together? " + f.title);
      const unchecked = inputs.resolved.filter(m => m.identityStatus !== "verified").map(m => m.raw);
      if (unchecked.length) questions.push("Can we confirm the names and formulations for " + unchecked.join(", ") + "?");
      questions.push("How should I interpret my prescription instructions alongside my sleep routine?");
      output.unshift({title: "Questions to bring to your pharmacist", rows: questions});
    }
    return output;
  }
  return { localPlan, modelPlan, run };
})();

document.addEventListener("DOMContentLoaded", () => {
  const byId = id => document.getElementById(id);
  const form = byId("agent-form"), question = byId("agent-question"), output = byId("agent-output"), mode = byId("agent-mode");
  let pending;
  function clear() {
    pending?.abort();
    pending = null;
    ServerAgent.reset();
    output.replaceChildren();
    form.querySelector("[type=submit]").disabled = false;
  }
  function modeNote() {
    if (ServerAgent.isActive()) { byId("agent-mode-note").textContent = ServerAgent.note(); return; }
    byId("agent-mode-note").textContent = mode.value === "ollama"
      ? "Only your typed question goes to Ollama on this computer. Requires the local qwen2.5:1.5b model and opening this app from localhost."
      : "Questions are processed in your browser using the current list.";
  }
  modeNote();
  mode.addEventListener("change", () => { clear(); modeNote(); });
  byId("panel-medications").addEventListener("input", clear);
  byId("panel-medications").addEventListener("click", e => { if (e.target.closest("button")) clear(); });
  byId("resetBtn").addEventListener("click", () => { clear(); question.value = ""; });
  byId("edit-list").addEventListener("click", () => document.querySelector('[data-tab="medications"]').click());
  byId("agent-examples").addEventListener("click", e => {
    const button = e.target.closest("[data-question]");
    if (button) { question.value = button.dataset.question; form.requestSubmit(); }
  });
  function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  form.addEventListener("submit", async e => {
    e.preventDefault();
    clear();
    const prompt = question.value.trim();
    if (!prompt) { output.textContent = "Enter a question or select an example."; return; }
    if (ServerAgent.isActive()) { ServerAgent.ask(prompt); return; }
    const controller = new AbortController();
    pending = controller;
    const timer = setTimeout(() => controller.abort(), 90000);
    form.querySelector("[type=submit]").disabled = true;
    output.textContent = "Selecting review tools…";
    try {
      const steps = mode.value === "ollama" ? await ReviewAgent.modelPlan(prompt, controller.signal) : ReviewAgent.localPlan(prompt);
      if (pending !== controller) return;
      const results = ReviewAgent.run(steps, UI.getAgentInputs());
      output.replaceChildren();
      for (const result of results) {
        const panel = element("section", "", "panel");
        panel.append(element("h3", result.title));
        const list = document.createElement("ul");
        for (const row of result.rows) list.append(element("li", row));
        panel.append(list);
        if (result.source) panel.append(element("p", result.source, "agent-source"));
        output.append(panel);
      }
    } catch {
      if (pending === controller) output.textContent = mode.value === "ollama"
        ? "Ollama could not plan this review. Check that Ollama is running locally with qwen2.5:1.5b installed, or choose Built-in and ask again."
        : "The review could not finish. Check your medication entries and try again.";
    } finally {
      clearTimeout(timer);
      if (pending === controller) { pending = null; form.querySelector("[type=submit]").disabled = false; }
    }
  });
});
