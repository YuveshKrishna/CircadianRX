import * as Utils from "./Utils.js";
import * as DemoData from "./DemoData.js";

const RXNORM_BASE = "https://rxnav.nlm.nih.gov/REST";
const TIMEOUT_MS = 6000;

async function fetchWithTimeout(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function rxnormLookup(name) {
  const rxcuiJson = await fetchWithTimeout(
    RXNORM_BASE + "/rxcui.json?name=" + encodeURIComponent(name)
  );
  const rxcui = rxcuiJson?.idGroup?.rxnormId?.[0];
  if (!rxcui) return { status: "unmatched" };
  const propJson = await fetchWithTimeout(
    RXNORM_BASE + "/rxcui/" + encodeURIComponent(rxcui) + "/properties.json"
  );
  const props = propJson?.properties;
  return {
    status: "matched",
    rxcui,
    canonical: props?.name || null,
    synonym: props?.synonym || null
  };
}

/**
 * Resolve one medication entry. Never invents timing.
 * Returns identity with verification status and source.
 * Pass { lookup: false } to stay on this computer and skip the RxNorm request.
 */
async function resolve(entry, { lookup = true } = {}) {
  const raw = entry.name.trim();
  const normalized = Utils.normalizeName(raw);
  const aliasTarget = DemoData.aliasMap[raw.toLowerCase()];
  const aliasNormalized = aliasTarget ? Utils.normalizeName(aliasTarget) : null;

  // 1) Demo alias match (brand -> generic) — verified within demo dataset
  if (aliasNormalized) {
    return {
      raw,
      normalized: aliasNormalized,
      activeIngredient: aliasTarget,
      canonical: aliasTarget,
      identityStatus: "verified",
      identitySource: "Demo alias map (limited)",
      rxnorm: null,
      entry
    };
  }

  // 2) RxNorm terminology lookup
  let rx = null;
  let rxError = null;
  if (!lookup) rxError = "lookup not performed";
  else try {
    rx = await rxnormLookup(raw);
  } catch (e) {
    rxError = (e && e.name === "AbortError") ? "timeout" : "network error";
  }

  if (rx && rx.status === "matched") {
    return {
      raw,
      normalized: Utils.normalizeName(rx.canonical || raw),
      activeIngredient: null, // not independently established by terminology lookup
      canonical: rx.canonical,
      identityStatus: "verified",
      identitySource: "RxNorm (terminology only)",
      rxnorm: rx,
      entry
    };
  }
  if (rx && rx.status === "unmatched") {
    return {
      raw,
      normalized,
      activeIngredient: null,
      canonical: null,
      identityStatus: "unknown",
      identitySource: "RxNorm returned no match",
      rxnorm: null,
      entry
    };
  }
  // RxNorm failure — cannot verify. Do NOT fabricate a match.
  return {
    raw,
    normalized,
    activeIngredient: null,
    canonical: null,
    identityStatus: "unavailable",
    identitySource: rxError ? ("RxNorm unavailable: " + rxError) : "RxNorm unavailable",
    rxnorm: null,
    entry
  };
}

export { resolve };
