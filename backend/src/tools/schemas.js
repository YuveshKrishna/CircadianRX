// These JSON-serializable definitions can be passed directly as Messages API tools.
const text = description => ({ type: "string", pattern: "\\S", description });
const ids = description => ({ type: "array", items: text(description), uniqueItems: true });
const hour = { type: "integer", minimum: 0, maximum: 23, description: "Hour entered by the user, in local 24-hour time." };

function tool(name, description, properties, required = Object.keys(properties)) {
  return { name, description, input_schema: {
    type: "object", properties, required, additionalProperties: false
  } };
}

export const tools = [
  tool("resolve_medication", "Resolve one name with the prototype's alias map or RxNorm. Copy available inputs verbatim. Reuse the returned med ID in subsequent calls. Verification concerns terminology only.", {
    name: text("Medication name as supplied."),
    dose: { type: "string", description: "Optional form or strength as supplied, including units." },
    instructions: { type: "string", description: "Optional prescription instructions as supplied." }
  }, ["name"]),
  tool("screen_interactions", "Screen a list of med IDs for demo pair and duplicate findings. Matches may be provisional. The small dataset cannot establish safety.", {
    resolved_meds: ids("med ID from resolve_medication")
  }),
  tool("get_timing_guidance", "Classify an entry using its supplied instructions and the limited timing repository. Reuse the timing ID when building a schedule.", {
    med: text("med ID from resolve_medication")
  }),
  tool("build_schedule", "Build prototype schedule events using matching medication and timing IDs in the same order. Retain each event's scheduling limitations and source.", {
    meds: ids("med ID from resolve_medication"), timing: ids("timing ID from get_timing_guidance"),
    sleep_start: hour, sleep_end: hour
  }),
  tool("detect_conflicts", "Check event IDs against the supplied sleep window and the prototype's illustrative interval rule. These are scheduling checks. Missing times limit coverage.", {
    events: ids("event ID from build_schedule"), sleep_start: hour, sleep_end: hour
  }),
  tool("lookup_evidence", "Retrieve demo records for one drug. Use timing for timing notes or interactions for pair records mentioning the drug. A pair record alone does not establish that both medicines are on a person's list.", {
    drug: text("Drug name or known demo alias."), topic: text("Requested evidence topic. Available topics are timing and interactions.")
  }),
  tool("ask_user", "Pause this review and return one clarifying question for the user. Use when a drug name, instruction, or other necessary input needs clarification.", {
    question: text("The clarifying question to display.")
  })
];
