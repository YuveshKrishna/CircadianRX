import { randomUUID } from "node:crypto";
import Ajv from "ajv";
import { tools } from "./schemas.js";
import { normalizeName } from "../modules/Utils.js";
import { aliasMap, demoInteractions } from "../modules/DemoData.js";
import * as Evidence from "../modules/EvidenceRepository.js";
import * as Resolver from "../modules/MedicationResolver.js";
import * as Interactions from "../modules/InteractionService.js";
import * as Timing from "../modules/TimingEngine.js";
import * as Schedule from "../modules/SchedulePlanner.js";
import * as Conflicts from "../modules/ConflictDetector.js";

const registry = new Ajv();
const validators = new Map(tools.map(tool => [tool.name, registry.compile(tool.input_schema)]));
const missing = "insufficient_evidence";
const insufficient = reason => ({ status: missing, reason });
const pairSource = "Proto2 DemoData.demoInteractions and InteractionService.screen";
const scheduleSource = "Proto2 SchedulePlanner.build / parseInstructionTime";
const scheduleLimit = "Prototype display placement. Timing words map to example hours and parsed clock times retain only the hour. Confirm the original instructions before interpreting a displayed time.";

// Each review gets its own store. Only the server can create or dereference IDs.
// allowLookup is read on every call, so a caller can pause RxNorm requests mid-review.
export function createToolSession({ allowLookup = () => true } = {}) {
  const meds = new Map();
  const timings = new Map();
  const events = new Map();
  let pending = null;

  async function resolve_medication({ name, dose = "", instructions = "" }) {
    // Object prototype properties are not medication aliases.
    const key = name.trim().toLowerCase();
    if (!normalizeName(key) || (key in aliasMap && !Object.hasOwn(aliasMap, key))) {
      return insufficient("A recognizable medication name is required. Ask for the label spelling.");
    }
    const value = await Resolver.resolve({ name, form: dose, instructions, notes: "" }, { lookup: allowLookup() });
    const med = "med-" + randomUUID();
    const sourceRef = value.rxnorm ? "RxNorm RxCUI " + value.rxnorm.rxcui :
      value.activeIngredient ? "Proto2 DemoData.aliasMap[" + key + "]" : value.identitySource;
    meds.set(med, value);
    return { status: value.identityStatus === "verified" ? "ok" : missing, med,
      sourceRef, inputRef: med + ".entry", result: value };
  }

  function screen_interactions({ resolved_meds }) {
    if (!resolved_meds.length || resolved_meds.some(id => !meds.has(id))) {
      return insufficient("Supply medication IDs returned in this review.");
    }
    const list = resolved_meds.map(id => meds.get(id));
    const report = Interactions.screen(list);
    const verifiedNames = new Set(list.filter(m => m.identityStatus === "verified").map(m => m.normalized));
    const findings = report.findings.map(f => ({
      ...f, status: f.type === "interaction" && !(verifiedNames.has(f.a) && verifiedNames.has(f.b)) ? missing : "ok"
    }));
    // The prototype allows substring matching. Keep its findings, but distinguish
    // candidate matches from the exact pairs represented in the demo dataset.
    const uncoveredPairs = [];
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i].normalized, b = list[j].normalized;
        const covered = demoInteractions.some(rule =>
          (rule.a === a && rule.b === b) || (rule.a === b && rule.b === a));
        if (!covered) uncoveredPairs.push([resolved_meds[i], resolved_meds[j]]);
      }
    }
    const incomplete = !findings.length || report.unmatched.length || uncoveredPairs.length ||
      findings.some(f => f.status === missing);
    return { status: incomplete ? missing : "ok", sourceRef: pairSource,
      ...report, findings, uncoveredPairs,
      limitation: "Unverified names and substring matches require review. Absence of a finding in this demo cannot establish safety." };
  }

  function get_timing_guidance({ med }) {
    const entry = meds.get(med);
    if (!entry) return insufficient("Resolve the medication in this review first.");
    const result = Timing.classify(entry);
    const timing = "timing-" + randomUUID();
    const sourceRef = result.state === "prescribed" ? med + ".entry.instructions" :
      result.evidence?.sourceRef ?? "Proto2 EvidenceRepository.lookup";
    const provisional = result.evidence && (entry.identityStatus !== "verified" ||
      !result.evidence.match.includes(entry.normalized));
    const status = result.state === "insufficient" || provisional ? missing : "ok";
    timings.set(timing, { med, result, sourceRef, status });
    return { status, med, timing, sourceRef, result,
      ...(provisional ? { limitation: "The timing record is a candidate. Verify the medication identity." } : {}) };
  }

  function build_schedule({ meds: ids, timing, sleep_start, sleep_end }) {
    if (!ids.length || ids.length !== timing.length ||
        ids.some((id, i) => !meds.has(id) || timings.get(timing[i])?.med !== id)) {
      return insufficient("Supply one matching timing ID per medication, in the same order.");
    }
    // The planner sorts events and echoes med.raw. Carry the ID through that
    // display field so even two entries with the same name retain correct provenance.
    const inputs = ids.map(id => ({ ...meds.get(id), raw: id }));
    const guidance = new Map(timing.map(id => [timings.get(id).med, timings.get(id)]));
    const planned = Schedule.build(inputs, timing.map(id => timings.get(id).result), sleep_start, sleep_end);
    const rows = planned.map(item => {
      const med = item.medRaw, g = guidance.get(med);
      const result = { ...item, medRaw: meds.get(med).raw };
      const event = "event-" + randomUUID();
      const row = { event, med, result, sourceRef: scheduleSource, timingSourceRef: g.sourceRef,
        status: result.hour === null || g.status === missing ? missing : "ok" };
      events.set(event, row);
      return row;
    });
    return { status: rows.some(row => row.status === missing) ? missing : "ok", sourceRef: scheduleSource,
      sleep_start, sleep_end, events: rows, limitation: scheduleLimit };
  }

  function detect_conflicts({ events: ids, sleep_start, sleep_end }) {
    if (!ids.length || ids.some(id => !events.has(id))) return insufficient("Supply event IDs from this review.");
    const rows = ids.map(id => events.get(id));
    const conflicts = Conflicts.detect(rows.map(row => row.result), sleep_start, sleep_end);
    const sourceRef = "Proto2 ConflictDetector.detect";
    return { status: rows.some(row => row.status === missing) ? missing : "ok", sourceRef,
      events: ids, sleep_start, sleep_end, conflicts: conflicts.map(c => ({ ...c, sourceRef: sourceRef + " — " + c.constraint })),
      limitation: "Only prototype schedule placements and entered constraints were checked." };
  }

  function lookup_evidence({ drug, topic }) {
    const key = drug.trim().toLowerCase();
    const normalized = normalizeName(Object.hasOwn(aliasMap, key) ? aliasMap[key] : key);
    if (!normalized) return insufficient("Supply a drug name.");
    let records;
    let sourceRef;
    switch (topic.trim().toLowerCase()) {
      case "timing": {
        const record = Evidence.lookup(normalized);
        sourceRef = "Proto2 EvidenceRepository.lookup";
        if (record && !record.match.includes(normalized)) {
          return { ...insufficient("Only a partial name matched. Ask for the full drug name."), sourceRef, records: [] };
        }
        records = record ? [record] : [];
        break;
      }
      case "interactions":
        sourceRef = "Proto2 DemoData.demoInteractions";
        records = demoInteractions.filter(row => row.a === normalized || row.b === normalized);
        break;
      default:
        return insufficient("This repository covers timing and interactions. The requested topic has no records here.");
    }
    return { status: records.length ? "ok" : missing, sourceRef, drug, topic, records };
  }

  function ask_user({ question }) {
    pending = { status: "awaiting_user", pending_question: question.trim() };
    return pending;
  }

  const handlers = { resolve_medication, screen_interactions, get_timing_guidance, build_schedule,
    detect_conflicts, lookup_evidence, ask_user };
  return {
    async execute(name, input) {
      if (pending) return { ...pending };
      const validate = validators.get(name);
      if (!validate) return { status: "invalid_request", reason: "Unknown tool." };
      if (!validate(input)) {
        const absent = validate.errors.some(e => e.keyword === "required" || e.keyword === "pattern");
        return { status: absent ? missing : "invalid_request", reason: registry.errorsText(validate.errors) };
      }
      return structuredClone(await handlers[name](input));
    },
    resume() { pending = null; }
  };
}
