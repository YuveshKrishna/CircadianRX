import { ToolError } from "./registry.js";

const ENDPOINT = "https://api.fda.gov/drug/label.json";
const SECTIONS = {
  interactions: ["drug_interactions", "drug_interactions_table"],
  directions: ["dosage_and_administration"],
  warnings: ["boxed_warning", "warnings_and_cautions", "warnings"]
};
const MAX_TEXT = 6000;

/** Read one section of a US drug label from openFDA. The text is quoted, never interpreted here. */
export async function fetchLabelSection({ drug, section }, signal, request = fetch) {
  // Only letters, digits, spaces and hyphens reach the query, so a name cannot alter the search.
  const name = drug.toLowerCase().replace(/[^a-z0-9 -]/g, " ").replace(/\s+/g, " ").trim();
  if (!name) return { status: "insufficient_evidence", reason: "Supply a drug name in Latin letters." };
  const query = `(openfda.generic_name:"${name}" OR openfda.brand_name:"${name}")`;
  let response;
  try {
    response = await request(ENDPOINT + "?" + new URLSearchParams({ search: query, limit: "5" }), { signal, redirect: "error" });
  } catch (error) {
    throw new ToolError(error.name === "AbortError" ? "openFDA timed out." : "openFDA could not be reached.", { recoverable: true });
  }
  if (response.status === 404) return { status: "insufficient_evidence", reason: `openFDA has no label for "${name}".` };
  if (!response.ok) throw new ToolError("openFDA returned HTTP " + response.status + ".", { recoverable: response.status === 429 || response.status >= 500 });
  let body;
  try { body = await response.json(); } catch { throw new ToolError("openFDA returned unreadable data.", { recoverable: true }); }
  const labels = Array.isArray(body?.results) ? body.results : [];
  // Prefer a label whose only ingredient is the requested drug over a combination product.
  const single = label => (label.openfda?.generic_name ?? []).some(value => value.toLowerCase() === name);
  const fields = SECTIONS[section];
  const textOf = label => fields.map(field => label[field]).filter(Array.isArray).flat().filter(value => typeof value === "string")
    .join("\n").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  const label = [...labels].sort((a, b) => single(b) - single(a)).find(textOf);
  if (!label) return { status: "insufficient_evidence", reason: `The labels found for "${name}" have no ${section} section.` };
  const text = textOf(label);
  const setId = /^[0-9a-f-]{36}$/i.test(label.set_id ?? "") ? label.set_id : null;
  return {
    status: "ok", drug: name, section,
    product: { generic: label.openfda?.generic_name?.[0] ?? null, brand: label.openfda?.brand_name?.[0] ?? null,
      manufacturer: label.openfda?.manufacturer_name?.[0] ?? null },
    labelDate: /^\d{8}$/.test(label.effective_time ?? "") ? label.effective_time.replace(/(\d{4})(\d\d)(\d\d)/, "$1-$2-$3") : null,
    text: text.slice(0, MAX_TEXT), truncated: text.length > MAX_TEXT,
    sourceRef: "openFDA drug label" + (setId ? " " + setId : ""),
    sourceUrl: setId ? "https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=" + setId : null,
    limitation: "One manufacturer's US label. It may differ from the user's product or country."
  };
}
