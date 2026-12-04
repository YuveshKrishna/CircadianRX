const records = [
  {
    match: ["atorvastatin", "simvastatin", "pravastatin", "rosuvastatin"],
    label: "statin (HMG-CoA reductase inhibitor)",
    consideration: "Evening dosing has been studied for some statins because cholesterol synthesis has a circadian peak.",
    sourceName: "Illustrative chronotherapy note (demo)",
    sourceRef: "Demo evidence record — statin timing",
    sourceUrl: null,
    verification: "demo",
    limitations: "Chronotherapy evidence varies by statin and formulation. Not individualized."
  },
  {
    match: ["prednisone", "prednisolone"],
    label: "systemic corticosteroid",
    consideration: "Morning dosing is often aligned with the natural cortisol rhythm in some indications.",
    sourceName: "Illustrative chronotherapy note (demo)",
    sourceRef: "Demo evidence record — corticosteroid timing",
    sourceUrl: null,
    verification: "demo",
    limitations: "Applies to some indications only; prescribed schedule always takes priority."
  }
];

function lookup(normalizedName) {
  for (const r of records) {
    if (r.match.some(m => normalizedName.includes(m) || m.includes(normalizedName))) return r;
  }
  return null;
}
function all() { return records.slice(); }

export { lookup, all };
