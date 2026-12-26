import * as Utils from "./Utils.js";

/**
 * Build a routine-aware schedule WITHOUT changing prescriptions.
 * Only uses explicit prescription instructions or, for evidence-only meds,
 * clearly labeled illustrative placement outside the sleep window.
 */
function build(resolvedMeds, timingResults, sleepStart, sleepEnd) {
  const events = [];
  const sleepSpansMidnight = sleepStart > sleepEnd;

  // Helper: is hour inside sleep window?
  function inSleep(h) {
    if (sleepSpansMidnight) return h >= sleepStart || h < sleepEnd;
    return h >= sleepStart && h < sleepEnd;
  }

  function firstActiveHour(start) {
    let h = start;
    for (let i = 0; i < 24; i++) {
      if (!inSleep(h)) return h;
      h = (h + 1) % 24;
    }
    return start;
  }

  resolvedMeds.forEach((med, idx) => {
    const t = timingResults[idx];
    const hasInstr = med.entry.instructions && med.entry.instructions.trim().length > 0;

    if (hasInstr) {
      // Attempt to extract a time hint from instructions (best-effort, clearly flagged)
      const parsed = parseInstructionTime(med.entry.instructions);
      events.push({
        medRaw: med.raw,
        hour: parsed.hour,
        timeLabel: parsed.hour != null ? Utils.fmtHour(parsed.hour) : "Time not specified in instruction",
        origin: "prescribed",
        originLabel: "Prescribed (user-entered)",
        status: "upcoming",
        statusUpdated: null,
        constraintNote: parsed.note
      });
    } else if (t.state === "evidence") {
      // Clearly labeled illustrative placement — not a prescription
      const h = firstActiveHour(sleepEnd);
      events.push({
        medRaw: med.raw,
        hour: h,
        timeLabel: Utils.fmtHour(h),
        origin: "illustrative",
        originLabel: "Illustrative placement (not a prescription)",
        status: "upcoming",
        statusUpdated: null,
        constraintNote: "This is an illustrative placeholder to show in the routine; it is not medical advice."
      });
    } else {
      // Insufficient evidence — no event time invented
      events.push({
        medRaw: med.raw,
        hour: null,
        timeLabel: "—",
        origin: "unspecified",
        originLabel: "No time available",
        status: "unavailable",
        statusUpdated: null,
        constraintNote: "No timing invented because evidence is insufficient."
      });
    }
  });

  events.sort((a, b) => {
    if (a.hour == null) return 1;
    if (b.hour == null) return -1;
    return a.hour - b.hour;
  });
  return events;
}

function explicitTime(match) {
  let hour = parseInt(match[1], 10);
  if (match[3] && hour >= 1 && hour <= 12) hour = hour % 12 + (match[3].toLowerCase() === "p" ? 12 : 0);
  return { hour, note: "Extracted explicit time from instruction." };
}

function parseInstructionTime(text) {
  const lower = text.toLowerCase();
  // An explicit HH:MM wins over words such as "evening", which only map to an example hour.
  const clock = text.match(/\b([01]?\d|2[0-3]):([0-5]\d)(?:\s*([ap])\.?m\b)?/i);
  if (clock) return explicitTime(clock);
  // "morning" / "evening" / "night" / "bedtime" style
  if (/\bmorning\b/.test(lower)) return { hour: 8, note: "Extracted from text: \"morning\"." };
  if (/\bevening\b/.test(lower)) return { hour: 20, note: "Extracted from text: \"evening\"." };
  if (/\bbedtime\b/.test(lower) || /\bat night\b/.test(lower)) return { hour: 22, note: "Extracted from text: \"bedtime/night\"." };
  if (/\bnoon\b/.test(lower) || /\bmidday\b/.test(lower)) return { hour: 12, note: "Extracted from text: \"noon\"." };
  // HH.MM is checked last because "2.50 mg" has the same shape as a time.
  const dotted = text.match(/\b([01]?\d|2[0-3])\.([0-5]\d)\b(?:\s*([ap])\.?m\b)?(?!\s*(?:mg|mcg|ml|g)\b)/i);
  if (dotted) return explicitTime(dotted);
  // "once daily" etc. — no time
  return { hour: null, note: "No clear clock time in the instruction text." };
}

export { build };
