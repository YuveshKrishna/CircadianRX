import { fmtHour } from "../modules/Utils.js";

// The review modules escape names for HTML. Evidence is plain text and is escaped where it is shown.
const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
const plain = value => String(value).replace(/&(?:amp|lt|gt|quot|#39);/g, entity => ENTITIES[entity]);

/**
 * Numbered record of everything the tools established in one run. The agent may cite only
 * these IDs, and findings marked "required" may not be left out of the final review.
 * Medication entries come back in list order, because parallel lookups finish in any order.
 */
export function createLedger(medications = []) {
  const items = [];
  const byKey = new Map();
  const names = new Map();     // med ID -> name as entered
  const rank = item => { const at = medications.findIndex(med => med.name.trim() === item.medication); return at < 0 ? medications.length : at; };
  const screened = new Set();  // med IDs that went through interaction screening
  return {
    names, screened,
    add(entry) {
      const key = [entry.kind, entry.title, entry.source].join("|");
      if (byKey.has(key)) return Object.assign(byKey.get(key), { detail: entry.detail, required: entry.required ?? false });
      const item = { id: "E" + (items.length + 1), required: false, url: null, ...entry };
      items.push(item);
      byKey.set(key, item);
      return item;
    },
    get: id => items.find(item => item.id === id),
    all: () => items,
    of: (...kinds) => items.filter(item => kinds.includes(item.kind)).sort((a, b) => rank(a) - rank(b)),
    /** True once a tool has produced something a review must account for. */
    hasFindings: () => items.some(item => !["user", "memory"].includes(item.kind))
  };
}

const collectors = {
  resolve_medication(result, ledger) {
    const value = result.result;
    if (!value) return [];
    ledger.names.set(result.med, value.raw);
    const verified = value.identityStatus === "verified";
    return [{ kind: "identity", medication: value.raw, title: value.raw, verified, source: value.identitySource + (value.rxnorm ? ` · RxCUI ${value.rxnorm.rxcui}` : ""),
      detail: verified ? `Recognized${value.canonical ? " as " + value.canonical : ""}.` : "The name could not be verified." }];
  },
  screen_interactions(result, ledger, input) {
    if (!result.findings) return [];
    input.resolved_meds.forEach(id => ledger.screened.add(id));
    const count = input.resolved_meds.length;
    const pairs = count * (count - 1) / 2;
    ledger.uncovered = { pairs, without: result.uncoveredPairs.length };
    return [
      ...result.findings.map(f => ({ kind: f.type, required: true, source: f.sourceRef, severity: f.severity,
        title: f.type === "duplicate" ? f.title + ": " + input.resolved_meds.map(id => ledger.names.get(id)).filter(name => plain(f.detail).includes(`"${name}"`)).join(" / ") : f.title,
        detail: f.mechanism + (f.status === "insufficient_evidence" ? " At least one name in this pair is unverified." : "") + " " + f.nextStep })),
      { kind: "coverage", title: "Interaction check coverage", source: `${result.datasetSize} illustrative pair records and a duplicate-name check`,
        detail: `Pairs on this list without a record here: ${result.uncoveredPairs.length} of ${pairs}. This check says nothing about them.` }
    ];
  },
  get_timing_guidance(result, ledger) {
    if (!result.result) return [];
    const name = ledger.names.get(result.med);
    return [{ kind: "timing", medication: name, title: name + " timing", source: result.result.state === "prescribed" ? "Instructions you entered" : result.sourceRef,
      detail: result.result.evidence ? result.result.detail + " " + result.result.evidence.limitations : result.result.label + "." }];
  },
  build_schedule(result, ledger) {
    return (result.events ?? []).map(row => ({ kind: "schedule", medication: ledger.names.get(row.med), title: ledger.names.get(row.med) + " schedule", placed: row.result.origin === "prescribed" && row.result.hour !== null,
      source: row.result.origin === "prescribed" ? "Instructions you entered" : row.timingSourceRef,
      detail: row.result.hour === null ? "No clock time could be read." :
        row.result.origin === "prescribed" ? `${row.result.timeLabel}. ${row.result.constraintNote}` : "No instructions were entered, so there is no prescribed time." }));
  },
  detect_conflicts(result) {
    if (!result.conflicts) return [];
    const window = `${fmtHour(result.sleep_start)}–${fmtHour(result.sleep_end)}`;
    return [
      ...result.conflicts.map(c => ({ kind: "conflict", required: true, title: c.title + ": " + plain(c.detail.match(/"(.*?)"/)?.[1] ?? ""),
        source: c.constraint, detail: plain(c.detail) + " " + c.nextStep })),
      { kind: "schedule", title: "Sleep window check", source: "Your sleep window " + window, placed: true,
        detail: result.conflicts.length ? `Conflicts flagged: ${result.conflicts.length}.` : "No placed time falls inside the entered sleep window." }
    ];
  },
  lookup_evidence: result => (result.records ?? []).map(record => ({ kind: result.topic.trim().toLowerCase() === "timing" ? "timing" : "reference",
    title: record.title ?? record.label, source: record.sourceRef, detail: record.mechanism ?? record.consideration })),
  lookup_drug_label: result => result.status !== "ok" ? [] : [{ kind: "label", title: `${result.drug} label: ${result.section}`,
    source: result.sourceRef + (result.labelDate ? ", dated " + result.labelDate : ""), url: result.sourceUrl, detail: result.limitation }],
  recall: result => result.memories?.length || result.earlierReviews?.length
    ? [{ kind: "memory", title: "Your saved memories and earlier reviews", source: "Stored on this server", detail: "Earlier results may be out of date." }] : [],
  ask_user: result => result.status !== "answered" ? [] : [{ kind: "user", title: "Your answer: " + result.question, source: "You", detail: result.answer }]
};

/** Record what a successful call established and return the IDs the agent can cite. */
export function recordEvidence(ledger, tool, input, result) {
  return (collectors[tool]?.(result, ledger, input) ?? []).map(entry => {
    const { id, title, required } = ledger.add(entry);
    return { id, about: title, ...(required ? { must_be_reported: true } : {}) };
  });
}
