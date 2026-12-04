// Synthetic demo patient — clearly labeled in the UI as demo data.
const demoMedications = [
  { name: "warfarin", instructions: "Take once daily in the evening as prescribed", form: "tablet 5 mg", notes: "Demo data" },
  { name: "aspirin", instructions: "Take once daily with food", form: "tablet 81 mg", notes: "Demo data" },
  { name: "atorvastatin", instructions: "Take once daily in the evening", form: "tablet 20 mg", notes: "Demo data" },
  { name: "metformin", instructions: "Take twice daily with meals", form: "tablet 500 mg", notes: "Demo data" }
];
const demoSleepStart = 23;
const demoSleepEnd = 7;

// Demonstration interaction dataset — explicitly limited.
// Schema: pair of normalized active ingredients + source metadata.
const demoInteractions = [
  {
    id: "warfarin-aspirin",
    a: "warfarin",
    b: "aspirin",
    severity: "severe",
    label: "Severe",
    title: "Warfarin + Aspirin — increased bleeding risk",
    mechanism: "Aspirin's antiplatelet effect combines with warfarin's anticoagulant effect, increasing risk of serious bleeding (including GI and intracranial).",
    sourceName: "Demo dataset — illustrative, not a validated clinical interaction database",
    sourceRef: "Demo entry warfarin-aspirin",
    sourceUrl: null,
    nextStep: "Do not change or stop either medicine. Contact your prescriber or pharmacist to review this combination.",
    limitations: "This is demonstration data only and does not represent comprehensive screening."
  },
  {
    id: "atorvastatin-macrolide",
    a: "atorvastatin",
    b: "clarithromycin",
    severity: "severe",
    label: "Severe",
    title: "Atorvastatin + Clarithromycin — myopathy risk",
    mechanism: "Clarithromycin inhibits CYP3A4, which can raise atorvastatin exposure and increase the risk of muscle injury.",
    sourceName: "Demo dataset — illustrative, not a validated clinical interaction database",
    sourceRef: "Demo entry atorvastatin-macrolide",
    sourceUrl: null,
    nextStep: "If you take both, ask your prescriber or pharmacist to review the combination before making any changes.",
    limitations: "Demonstration data only."
  },
  {
    id: "ibuprofen-aspirin",
    a: "ibuprofen",
    b: "aspirin",
    severity: "moderate",
    label: "Moderate",
    title: "Ibuprofen + Low-dose aspirin — possible reduced cardioprotection",
    mechanism: "Ibuprofen taken close to low-dose aspirin may compete at COX-1 and reduce aspirin's antiplatelet effect.",
    sourceName: "Demo dataset — illustrative",
    sourceRef: "Demo entry ibuprofen-aspirin",
    sourceUrl: null,
    nextStep: "Ask a pharmacist about spacing these doses and whether this matters for your prescription.",
    limitations: "Demonstration data only; timing interaction may not apply to every formulation."
  }
];

// Generic-name aliases for demonstration matching only.
// Brand -> generic mapping is intentionally limited; only verified common generics included.
const aliasMap = {
  coumadin: "warfarin",
  glucophage: "metformin",
  lipitor: "atorvastatin",
  norvasc: "amlodipine",
  biaxin: "clarithromycin",
  advil: "ibuprofen",
  motrin: "ibuprofen",
  "acetylsalicylic acid": "aspirin"
};

export { demoMedications, demoSleepStart, demoSleepEnd, demoInteractions, aliasMap };
