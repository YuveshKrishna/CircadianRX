import { ToolError } from "./registry.js";

const ENDPOINT = "https://api.fda.gov/drug/label.json";
const SECTIONS = {
  // Over-the-counter labels list interactions under "Ask a doctor or pharmacist before use".
  interactions: ["drug_interactions", "ask_doctor_or_pharmacist"],
  directions: ["dosage_and_administration"],
  warnings: ["boxed_warning", "warnings_and_cautions", "warnings"]
};
const MAX_TEXT = 6000;

/** Read one section of a US drug label from openFDA. The text is quoted, never interpreted here. */
export async function fetchLabelSection({ drug, section }, signal, request = fetch) {
  // Only letters, digits, spaces and hyphens reach the query, so a name cannot alter the search.
  const name = drug.toLowerCase().replace(/[^a-z0-9 -]/g, " ").replace(/\s+/g, " ").trim();
  if (!name) return { status: "insufficient_evidence", reason: "Supply a drug name in Latin letters." };
  const fields = SECTIONS[section];
  const query = `(openfda.generic_name:"${name}" OR openfda.brand_name:"${name}") AND _exists_:(${fields.join(" OR ")})`;
  let response;
  try {
    response = await request(ENDPOINT + "?" + new URLSearchParams({ search: query, limit: "10" }), { signal, redirect: "error" });
  } catch (error) {
    throw new ToolError(error.name === "AbortError" ? "openFDA timed out." : "openFDA could not be reached.", { recoverable: true });
  }
  if (response.status === 404) return { status: "insufficient_evidence", reason: `openFDA has no label for "${name}" with ${section === "interactions" ? "an" : "a"} ${section} section.` };
  if (!response.ok) throw new ToolError("openFDA returned HTTP " + response.status + ".", { recoverable: response.status === 429 || response.status >= 500 });
  let body;
  try { body = await response.json(); } catch { throw new ToolError("openFDA returned unreadable data.", { recoverable: true }); }
  const labels = Array.isArray(body?.results) ? body.results : [];
  // For a generic name, prefer a product with that single ingredient. For a brand, prefer that exact brand.
  const ingredients = label => label.openfda?.substance_name ?? [];
  const single = label => ingredients(label).length === 1 && (label.openfda.generic_name ?? []).some(value => value.toLowerCase().includes(name));
  const suits = label => single(label) || (label.openfda?.brand_name ?? []).some(value => value.toLowerCase() === name);
  const textOf = label => fields.map(field => label[field]).filter(Array.isArray).flat().filter(value => typeof value === "string")
    .join("\n").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  const label = [...labels].sort((a, b) => suits(b) - suits(a)).find(textOf);
  if (!label) return { status: "insufficient_evidence", reason: `The labels found for "${name}" have no ${section} section.` };
  const text = textOf(label);
  const combined = ingredients(label).length > 1;
  const setId = /^[0-9a-f-]{36}$/i.test(label.set_id ?? "") ? label.set_id : null;
  const product = label.openfda?.brand_name?.[0] ?? label.openfda?.generic_name?.[0] ?? name;
  return {
    status: "ok", drug: name, section,
    product: { generic: label.openfda?.generic_name?.[0] ?? null, brand: label.openfda?.brand_name?.[0] ?? null,
      manufacturer: label.openfda?.manufacturer_name?.[0] ?? null, ingredients: ingredients(label) },
    labelDate: /^\d{8}$/.test(label.effective_time ?? "") ? label.effective_time.replace(/(\d{4})(\d\d)(\d\d)/, "$1-$2-$3") : null,
    text: text.slice(0, MAX_TEXT), truncated: text.length > MAX_TEXT,
    sourceRef: `openFDA drug label for ${product}` + (setId ? " " + setId : ""),
    sourceUrl: setId ? "https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=" + setId : null,
    limitation: (combined ? `This product combines ${ingredients(label).join(", ")}, so parts of the label may not apply to ${name} alone. ` : "") +
      "One manufacturer's US label. It may differ from the user's product or country."
  };
}
