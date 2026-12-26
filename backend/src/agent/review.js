const DISCLAIMER = "Educational prototype. Take medication decisions to your pharmacist or prescriber.";
const INTERACTION_SOURCES = new Set(["interaction", "duplicate", "label", "reference", "coverage"]);

const text = (maxLength, description) => ({ type: "string", pattern: "\\S", maxLength, description });
export const reviewSchema = {
  type: "object", additionalProperties: false, required: ["summary", "items", "questions"],
  properties: {
    summary: text(1200, "Direct answer to the user's question in one to three plain sentences."),
    items: { type: "array", maxItems: 25, items: {
      type: "object", additionalProperties: false, required: ["kind", "title", "detail", "evidence"],
      properties: {
        kind: { type: "string", enum: ["interaction", "identity", "timing", "schedule", "other"] },
        title: text(200, "Short finding title."),
        detail: text(1500, "What the evidence says and what it does not establish."),
        evidence: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string" }, description: "Evidence IDs such as E3, returned by tools in this review." }
      } } },
    questions: { type: "array", maxItems: 10, items: text(400, "A question the user can take to a pharmacist or prescriber.") },
    save_title: text(120, "Set only when the user asked to save or export the review. Requests approval to save it as a Markdown report with this title.")
  }
};

// A backstop behind the system prompt. It looks for instructions to change treatment and for
// claims of safety. Quoted text, questions and negated sentences are left alone.
const ACTION = "(?:stop|start|skip|double|halve|increase|decrease|reduce|raise|lower|discontinue|switch|replace)";
const DIRECTIVE = new RegExp(`(?:^|\\b(?:you (?:should|can|could|may|must|need to)|please|i (?:recommend|suggest|advise)(?: that)?(?: you)?)\\s+)(?:\\w+ly\\s+)?${ACTION}(?:ping|ing)?\\b.{0,80}\\b(?:dos(?:e|es|age|ing)|taking|medicines?|medications?|tablets?|pills?|it|them|\\d+ ?mg)\\b`, "i");
const SAFE = /\b(?:is|are|it's|they're|be)\s+(?:\w+\s+){0,3}(?:safe|fine|ok|okay|harmless)\b.{0,60}\b(?:take|taken|taking|together|combine|combined|combination|use|continue)\b/i;
const NEGATED = /\b(?:do not|don't|never|cannot|can't|not|whether|ask (?:your|a|the))\b/i;

export function adviceProblems(...parts) {
  const problems = [];
  for (const part of parts.filter(Boolean)) {
    const unquoted = part.replace(/“[^”]*”|"[^"]*"/g, "…");
    for (const raw of unquoted.split(/(?<=[.!?])\s+|\n+/)) {
      const sentence = raw.replace(/^[\s\-*•\d.)]+/, "");
      if (sentence.endsWith("?") || NEGATED.test(sentence)) continue;
      if (DIRECTIVE.test(sentence) || SAFE.test(sentence)) {
        problems.push({ code: "treatment_advice", message: `Rewrite this so it does not direct treatment or claim safety: "${sentence.slice(0, 160)}"` });
      }
    }
  }
  return problems;
}

/** Check a proposed review against what the tools returned. An empty list means it is accepted. */
export function verifyReview(review, ledger) {
  const problems = [];
  const cited = new Set(review.items.flatMap(item => item.evidence));
  for (const item of review.items) {
    const unknown = item.evidence.filter(id => !ledger.get(id));
    if (unknown.length) problems.push({ code: "unknown_evidence", message: `"${item.title}" cites ${unknown.join(", ")}, which no tool returned.` });
    else if (item.kind === "interaction" && !item.evidence.some(id => INTERACTION_SOURCES.has(ledger.get(id).kind))) {
      problems.push({ code: "wrong_evidence", message: `"${item.title}" is an interaction claim but cites no interaction or label evidence.` });
    }
  }
  for (const item of ledger.all()) {
    if (item.required && !cited.has(item.id)) problems.push({ code: "missing_finding", message: `Report ${item.id}: ${item.title}` });
  }
  return [...problems, ...adviceProblems(review.summary, ...review.items.flatMap(item => [item.title, item.detail]), ...review.questions)];
}

/** Limits stated by the server itself, whatever the review says. */
export function limitationsFor(ledger, medications) {
  const list = names => [...new Set(names)].join(", ");
  const notes = [];
  const unverified = ledger.of("identity").filter(item => !item.verified).map(item => item.title);
  if (unverified.length) notes.push(`These names could not be verified: ${list(unverified)}.`);
  if (ledger.screened.size) {
    const screened = new Set([...ledger.screened].map(id => ledger.names.get(id)?.trim().toLowerCase()));
    const left = medications.filter(med => !screened.has(med.name.trim().toLowerCase())).map(med => med.name);
    if (left.length) notes.push(`Not included in the interaction check: ${list(left)}.`);
    if (ledger.uncovered.without) notes.push(`Pairs with no record in the small demo dataset: ${ledger.uncovered.without} of ${ledger.uncovered.pairs}. The absence of a finding does not mean a combination is safe.`);
  }
  if (ledger.of("schedule").length) notes.push("Displayed hours come from the entered instructions. Words such as “evening” map to an example hour.");
  return [...notes, DISCLAIMER];
}

export function buildResult(review, ledger, medications, compiledBy) {
  return {
    type: "review", compiledBy, summary: review.summary, questions: review.questions,
    items: review.items.map(({ kind, title, detail, evidence }) => ({ kind, title, detail,
      sources: evidence.map(id => ledger.get(id)).filter(Boolean).map(({ id, title: about, source, url }) => ({ id, about, source, url })) })),
    limitations: limitationsFor(ledger, medications)
  };
}

/** Assemble a review directly from the evidence, without a language model. */
export function composeReview(ledger) {
  const items = [];
  const interactions = ledger.of("interaction", "duplicate");
  const coverage = ledger.of("coverage");
  const conflicts = ledger.of("conflict");
  const identities = ledger.of("identity");
  const schedule = ledger.of("schedule");
  const timing = ledger.of("timing", "reference");
  const labels = ledger.of("label");
  const lines = list => list.map(item => `${item.title}: ${item.detail}`).join(" ");
  const ids = list => list.map(item => item.id).slice(0, 60);
  for (const item of interactions) items.push({ kind: "interaction", title: item.title, detail: item.detail, evidence: [item.id] });
  if (coverage.length) items.push({ kind: "interaction", title: interactions.length ? "What the interaction check covered" : "No matching pair or duplicate found",
    detail: coverage[0].detail + " Other interactions may exist.", evidence: ids(coverage) });
  if (identities.length) items.push({ kind: "identity", title: "Medication names", detail: lines(identities).slice(0, 1500), evidence: ids(identities) });
  for (const item of conflicts) items.push({ kind: "schedule", title: item.title, detail: item.detail, evidence: [item.id] });
  if (schedule.length) items.push({ kind: "schedule", title: "Times on your list", detail: lines(schedule).slice(0, 1500), evidence: ids(schedule) });
  else if (timing.length) items.push({ kind: "timing", title: "Timing notes", detail: lines(timing).slice(0, 1500), evidence: ids(timing) });
  if (labels.length) items.push({ kind: "other", title: "Drug labels retrieved", detail: "Open the linked labels to read these sections with your pharmacist.", evidence: ids(labels) });

  const unverified = identities.filter(item => !item.verified).map(item => item.title);
  const questions = [
    ...interactions.slice(0, 5).map(item => `Could we review this flag together? ${item.title}`),
    ...conflicts.slice(0, 2).map(item => `How does this fit my routine? ${item.title}`),
    ...(unverified.length ? [`Can we confirm the names and formulations for ${unverified.join(", ")}?`.slice(0, 400)] : []),
    ...(schedule.some(item => !item.placed) ? ["When should I take the medicines whose instructions give no clock time?"] : [])
  ];
  const count = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;
  const parts = [];
  if (coverage.length) parts.push(interactions.length ? `The limited demo dataset returned ${count(interactions.length, "flag")} to discuss.` : "The limited demo dataset returned no flag. That does not establish safety.");
  if (identities.length) parts.push(`Names verified: ${identities.length - unverified.length} of ${identities.length}.`);
  if (schedule.length) parts.push(conflicts.length ? `The schedule check found ${count(conflicts.length, "conflict")}.` : "No schedule conflict was found among the times that could be read.");
  return { summary: parts.join(" ") || "The checks returned no findings.", items: items.slice(0, 25), questions: questions.map(q => q.slice(0, 400)) };
}

/** Plain text for conversation context and Markdown reports. */
export function renderResult(result, { heading } = {}) {
  if (result.type === "message") return result.text;
  const clean = value => String(value).replace(/\s+/g, " ").trim();
  // Report text can contain quoted label or user text, so Markdown control characters are escaped.
  const md = value => heading ? clean(value).replace(/[\\`*_[\]<>#|]/g, "\\$&") : clean(value);
  return [
    ...(heading ? [`# ${md(heading.title)}`, "", `Created ${heading.date} by CircadianRx`, ""] : []),
    md(result.summary), "",
    ...result.items.flatMap(item => [`## ${md(item.title)}`, "", md(item.detail), "",
      ...item.sources.map(source => `- Source: ${md(source.source)}${source.url ? ` <${source.url}>` : ""}`), ""]),
    ...(result.questions.length ? ["## Questions for your pharmacist", "", ...result.questions.map(q => "- " + md(q)), ""] : []),
    "## Limits of this review", "", ...result.limitations.map(note => "- " + md(note))
  ].join("\n") + "\n";
}
