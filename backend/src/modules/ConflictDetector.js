import * as Utils from "./Utils.js";

/**
 * Deterministic check of explicit, user-entered constraints.
 * Never changes the prescription. A scheduling conflict is NOT the same
 * as a clinical drug interaction and is labeled separately.
 */
function detect(events, sleepStart, sleepEnd) {
  const conflicts = [];
  // Check: an event placed inside the reported sleep window when the user asked to avoid reminders during sleep.
  // We treat reported sleep as an explicit preference if an event is inside it.
  function inSleep(h) {
    if (h == null) return false;
    const spans = sleepStart > sleepEnd;
    if (spans) return h >= sleepStart || h < sleepEnd;
    return h >= sleepStart && h < sleepEnd;
  }
  events.forEach(ev => {
    if (ev.hour == null) return;
    if (inSleep(ev.hour)) {
      conflicts.push({
        severity: "low",
        title: "Scheduled event falls inside your reported sleep window",
        detail: "\"" + Utils.escapeHTML(ev.medRaw) + "\" is scheduled at " + Utils.fmtHour(ev.hour) +
                ", which is inside your entered sleep window (" + Utils.fmtHour(sleepStart) + "–" + Utils.fmtHour(sleepEnd) + ").",
        constraint: "User-entered sleep window.",
        nextStep: "If you wish to avoid reminders during sleep, adjust the reminder preference — but do not change the medication schedule without professional guidance."
      });
    }
  });

  // Example of explicit interval-style constraint:
  // If two prescribed events for the SAME medication are less than 4 hours apart, flag for review.
  const byMed = new Map();
  events.forEach(ev => {
    if (ev.hour == null || ev.origin !== "prescribed") return;
    const key = ev.medRaw.toLowerCase();
    if (!byMed.has(key)) byMed.set(key, []);
    byMed.get(key).push(ev);
  });
  byMed.forEach((list, med) => {
    for (let i = 1; i < list.length; i++) {
      let gap = list[i].hour - list[i - 1].hour;
      if (gap < 0) gap += 24;
      if (gap > 0 && gap < 4) {
        conflicts.push({
          severity: "high",
          title: "Two prescribed events for the same medication are less than 4 hours apart",
          detail: "For \"" + Utils.escapeHTML(med) + "\", events at " + Utils.fmtHour(list[i - 1].hour) +
                  " and " + Utils.fmtHour(list[i].hour) + " are only " + gap + " hour(s) apart.",
          constraint: "Illustrative local minimum-interval check (4h) — not a validated clinical rule.",
          nextStep: "Confirm the intended schedule with your prescriber or pharmacist. Do not change the prescription independently."
        });
      }
    }
  });

  return conflicts;
}

export { detect };
