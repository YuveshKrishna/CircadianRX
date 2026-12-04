import * as Utils from "./Utils.js";
import * as EvidenceRepository from "./EvidenceRepository.js";

/**
 * Classify a medication's timing into one of three states:
 *  - evidence-supported timing consideration
 *  - routine organization only
 *  - insufficient evidence
 * Prescribed instructions, if entered, always win and are preserved verbatim.
 */
function classify(med) {
  const entry = med.entry;
  const hasInstructions = entry.instructions && entry.instructions.trim().length > 0;

  if (hasInstructions) {
    return {
      state: "prescribed",
      label: "Prescribed schedule",
      detail: "Your entered instruction is preserved exactly: \"" +
              Utils.escapeHTML(entry.instructions) + "\"",
      evidence: null,
      note: "The app will help place this instruction into your routine but will not change it."
    };
  }

  // No instruction — only offer an evidence-supported consideration if it exists
  const ev = EvidenceRepository.lookup(med.normalized);
  if (ev) {
    return {
      state: "evidence",
      label: "Evidence-supported timing consideration",
      detail: ev.consideration,
      evidence: ev,
      note: "This is a general consideration from a limited demonstration record, not an individualized prescription."
    };
  }

  // Insufficient evidence — do NOT invent midday default
  return {
    state: "insufficient",
    label: "Insufficient evidence to personalize timing",
    detail: "No verified prescription instruction was entered, and no reliable timing consideration is available for this medication in the current demonstration dataset.",
    evidence: null,
    note: "Check your medication's official instructions or ask your pharmacist. This app will not guess a time."
  };
}

export { classify };
