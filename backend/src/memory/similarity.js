import { aliasMap } from "../modules/DemoData.js";

// Local lexical vectors: words (with demo brand names mapped to generics) plus character
// trigrams, so "reminders" still matches "reminder" and "Coumadin" matches "warfarin".
const STOP = new Set("a an and any are as at be can check do does for from give have help i in into is it list me my of on or should show that the these this to was what when which with would".split(" "));

export function terms(text) {
  const counts = new Map();
  const add = (term, weight) => counts.set(term, (counts.get(term) || 0) + weight);
  for (const word of String(text).toLowerCase().normalize("NFKD").match(/[\p{L}\p{N}]+/gu) || []) {
    if (STOP.has(word)) continue;
    const token = Object.hasOwn(aliasMap, word) ? aliasMap[word] : word;
    add("w:" + token, 1);
    if (token.length > 3) {
      const padded = `_${token}_`;
      // Together a word's trigrams carry about as much weight as the word itself.
      const weight = 1 / Math.sqrt(padded.length - 2);
      for (let i = 0; i + 3 <= padded.length; i++) add("t:" + padded.slice(i, i + 3), weight);
    }
  }
  return counts;
}

/** TF-IDF cosine similarity of a query against a list of texts, each from 0 to 1. */
export function lexicalScores(query, texts) {
  const documents = texts.map(terms);
  const frequency = new Map();
  for (const document of documents) for (const term of document.keys()) frequency.set(term, (frequency.get(term) || 0) + 1);
  const idf = term => 1 + Math.log((documents.length + 1) / (1 + (frequency.get(term) || 0)));
  const norm = document => Math.sqrt([...document].reduce((sum, [term, count]) => sum + (count * idf(term)) ** 2, 0));
  const wanted = terms(query);
  const length = norm(wanted);
  return documents.map(document => {
    let product = 0;
    for (const [term, count] of wanted) if (document.has(term)) product += count * document.get(term) * idf(term) ** 2;
    return product / (length * norm(document) || 1);
  });
}

export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let product = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { product += a[i] * b[i]; x += a[i] ** 2; y += b[i] ** 2; }
  return product / (Math.sqrt(x * y) || 1);
}

/** Optional embeddings from a local Ollama service. Returns null when unavailable. */
export function createEmbedder(options, { fetch: request = (...args) => fetch(...args), logger, timeoutMs = 5000 } = {}) {
  if (!options) return null;
  return {
    model: options.model,
    async embed(text) {
      try {
        const response = await request(options.url.replace(/\/$/, "") + "/api/embed", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: options.model, input: text }), signal: AbortSignal.timeout(timeoutMs)
        });
        if (!response.ok) throw new Error("HTTP " + response.status);
        const vector = (await response.json())?.embeddings?.[0];
        if (!Array.isArray(vector) || !vector.length || !vector.every(Number.isFinite)) throw new Error("Invalid embedding");
        return vector;
      } catch (error) {
        logger?.warn("embedding_unavailable", { reason: error.name === "TimeoutError" ? "timeout" : "request failed" });
        return null;
      }
    }
  };
}
