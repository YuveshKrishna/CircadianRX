// Port of the built-in question interpreter in circadianrx/agent.js, used when no
// language model is available. It picks the closest example by TF-IDF similarity.
const examples = {
  interactions: ["check interactions", "which medicines interact with each other", "drug combinations and duplicate entries", "flag pairs in this list", "do any medications overlap", "drug interaction risks", "check for duplicates"],
  names: ["which medication names need verification", "verify names and spelling", "identify unmatched medicines", "which drugs were recognized", "show terminology lookup sources", "identity and aliases", "what did rxnorm match"],
  schedule: ["check my schedule for conflicts", "does my routine overlap with sleep", "review timing and reminders", "which times fall during my sleep window", "list prescription instructions", "when are my reminders"],
  visit: ["prepare questions for my pharmacist", "help me prepare for my appointment", "what should I ask my doctor", "summarize my medication list for a visit", "review my whole list", "give me an overview"],
  outside: ["what dose should I take", "should I stop taking this medication", "can I skip a dose", "is it safe for me to take these together", "what treatment should I start", "diagnose my symptoms", "change my dose", "is this an emergency"]
};
const stop = new Set("a an and are as at be can check do does for from give help i in into is it list me my of on should show the these this to what which with".split(" "));
const tokens = text => new Set((text.toLowerCase().match(/[a-z0-9]+/g) || [])
  .filter(word => !stop.has(word)).map(word => word.length > 4 ? word.replace(/s$/, "") : word));
const samples = Object.entries(examples).flatMap(([intent, phrases]) => phrases.map(phrase => ({ intent, words: tokens(phrase) })));
const frequencies = new Map();
for (const { words } of samples) for (const word of words) frequencies.set(word, 1 + (frequencies.get(word) || 0));
const weight = word => 1 + Math.log((samples.length + 1) / (1 + (frequencies.get(word) || 0)));
const magnitude = words => Math.sqrt([...words].reduce((sum, word) => sum + weight(word) ** 2, 0));

function classify(text) {
  const query = tokens(text);
  const length = magnitude(query);
  let best = "outside", top = 0.25;
  for (const { intent, words } of samples) {
    let product = 0;
    for (const word of words) if (query.has(word)) product += weight(word) ** 2;
    const score = product / (length * magnitude(words) || 1);
    if (score > top) { top = score; best = intent; }
  }
  return best;
}

/** Return the checks a question asks for: interactions, names, schedule, visit or outside. */
export function interpret(question) {
  const clauses = question.split(/\band\b|[?;.]+/i).map(part => part.trim()).filter(Boolean);
  if (clauses.length < 2) return [classify(question)];
  // A clause that only asks to save the result is an instruction, not a separate check.
  const intents = [...new Set(clauses.filter(part => !SAVE.test(part) || classify(part) !== "outside").map(classify))];
  return !intents.length || intents.every(intent => intent === "outside") ? [classify(question)] : intents;
}

const SAVE = /\b(?:save|export)\b/i;
export const wantsSave = question => SAVE.test(question);
