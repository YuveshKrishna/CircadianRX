import * as Utils from "./Utils.js";
import * as DemoData from "./DemoData.js";

/**
 * Screen resolved medications against the limited demo dataset.
 * Never reports "safe"; reports findings and explicit "no finding returned".
 */
function screen(resolvedMeds) {
  const findings = [];
  const unmatched = [];
  const normalizedSet = new Map(); // normalized -> display raw
  resolvedMeds.forEach(m => {
    if (m.normalized) normalizedSet.set(m.normalized, m.raw);
  });

  // duplicate detection (by active ingredient where known, else normalized name)
  const seen = new Map();
  resolvedMeds.forEach(m => {
    const key = m.activeIngredient ? m.activeIngredient : m.normalized;
    if (!key) return;
    if (seen.has(key)) {
      findings.push({
        type: "duplicate",
        severity: "info",
        label: "Duplicate",
        title: "Possible duplicate entry",
        detail: "Two entries appear to refer to the same medication (\"" +
                Utils.escapeHTML(seen.get(key)) + "\" and \"" + Utils.escapeHTML(m.raw) + "\").",
        mechanism: "Duplicate entries can happen when a brand and its generic are both listed.",
        sourceName: "Local check (demo)",
        sourceRef: "Duplicate-name check",
        sourceUrl: null,
        nextStep: "Confirm with your prescriber or pharmacist that these are not duplicates before acting.",
        limitations: "Only matches exact normalized names or verified aliases; may miss other synonyms."
      });
    } else {
      seen.set(key, m.raw);
    }
  });

  // demo pair screening
  DemoData.demoInteractions.forEach(rule => {
    const hasA = normalizedSet.has(rule.a) ||
                 resolvedMeds.some(m => m.normalized.includes(rule.a) || rule.a.includes(m.normalized));
    const hasB = normalizedSet.has(rule.b) ||
                 resolvedMeds.some(m => m.normalized.includes(rule.b) || rule.b.includes(m.normalized));
    if (hasA && hasB) {
      findings.push({ type: "interaction", ...rule });
    }
  });

  // Track which medications are truly unmatched / unavailable
  resolvedMeds.forEach(m => {
    if (m.identityStatus === "unknown" || m.identityStatus === "unavailable") {
      unmatched.push(m);
    }
  });

  return {
    findings,
    unmatched,
    datasetSize: DemoData.demoInteractions.length,
    checkedPairs: normalizedSet.size
  };
}

export { screen };
