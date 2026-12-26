import { cosine, lexicalScores } from "./similarity.js";

export const MEMORY_KINDS = ["preference", "fact", "lesson"];
export const MAX_MEMORY_LENGTH = 300;
const MAX_MEMORIES = 200;

const publicMemory = ({ id, kind, content, uses, last_used_at, created_at, updated_at, run_id }) =>
  ({ id, kind, content, uses, lastUsedAt: last_used_at, createdAt: created_at, updatedAt: updated_at, runId: run_id });

/**
 * Semantic memory: preferences, facts and lessons the person approved or typed.
 * Episodic memory: outcomes of earlier runs, read from run history rather than copied,
 * so deleting a run also removes it from recall.
 */
export function createMemoryService(store, embedder = null) {
  async function rank(query, rows, text) {
    if (!rows.length) return [];
    const lexical = lexicalScores(query, rows.map(text));
    const vector = embedder && rows.some(row => row.vector_model === embedder.model) ? await embedder.embed(query) : null;
    return rows.map((row, i) => {
      const comparable = vector && row.vector_model === embedder.model;
      const semantic = comparable ? Math.max(0, cosine(vector, JSON.parse(row.vector))) : 0;
      return { row, score: comparable ? .7 * semantic + .3 * lexical[i] : lexical[i], lexical: lexical[i],
        relevant: lexical[i] >= .08 || semantic >= .6 };
    }).filter(item => item.relevant).sort((a, b) => b.score - a.score);
  }

  function clean(content) {
    const text = String(content).replace(/\s+/g, " ").trim();
    if (!text || text.length > MAX_MEMORY_LENGTH) throw new RangeError(`A memory must have 1 to ${MAX_MEMORY_LENGTH} characters.`);
    return text;
  }

  const service = {
    list: () => store.listMemories().map(publicMemory),
    /** Save a memory. A near-identical one of the same kind is updated instead of duplicated. */
    async save({ kind, content, runId = null }) {
      if (!MEMORY_KINDS.includes(kind)) throw new RangeError("Unknown memory kind.");
      const text = clean(content);
      const vector = embedder ? await embedder.embed(text) : null;
      const same = store.listMemories().filter(row => row.kind === kind);
      const scores = lexicalScores(text, same.map(row => row.content));
      const best = scores.reduce((top, score, i) => score > (scores[top] ?? 0) ? i : top, 0);
      const fields = { kind, content: text, vector, vectorModel: vector && embedder.model };
      if (scores[best] >= .9) return { ...publicMemory(store.updateMemory(same[best].id, fields)), updated: true };
      if (store.listMemories().length >= MAX_MEMORIES) throw new RangeError("Memory is full. Delete an entry first.");
      return { ...publicMemory(store.addMemory({ ...fields, runId })), updated: false };
    },
    async edit(id, { content, kind }) {
      const current = store.getMemory(id);
      if (!current) return null;
      if (kind && !MEMORY_KINDS.includes(kind)) throw new RangeError("Unknown memory kind.");
      const text = clean(content ?? current.content);
      const vector = embedder ? await embedder.embed(text) : null;
      return publicMemory(store.updateMemory(id, { content: text, kind: kind ?? current.kind, vector, vectorModel: vector && embedder.model }));
    },
    async search(query, limit = 5) {
      const found = (await rank(query, store.listMemories(), row => row.content)).slice(0, limit);
      store.touchMemories(found.map(item => item.row.id));
      return found.map(item => ({ ...publicMemory(item.row), score: Number(item.score.toFixed(3)) }));
    },
    async searchEpisodes(query, { limit = 3, exclude, excludeConversation } = {}) {
      const rows = store.completedRuns().filter(run => run.id !== exclude && run.conversation_id !== excludeConversation && run.result?.type === "review");
      const text = run => [run.question, run.result.summary, ...(run.input.medications || []).map(med => med.name)].join(" ");
      return (await rank(query, rows, text)).slice(0, limit).map(({ row }) => ({
        date: new Date(row.created_at).toISOString().slice(0, 10), question: row.question, summary: row.result.summary,
        medications: (row.input.medications || []).map(med => med.name), userRating: row.rating ?? undefined
      }));
    },
    /**
     * Memory placed in front of the agent at the start of a run. Preferences and lessons always
     * apply. Facts must match the question. Earlier reviews match on the question or the list,
     * except those already present as conversation history.
     */
    async forRun({ question, medications = [], conversationId, id }, settings) {
      const memories = settings.memory === "off" ? [] : store.listMemories();
      const guidance = memories.filter(row => row.kind !== "fact").slice(0, 15);
      const facts = (await rank(question, memories.filter(row => row.kind === "fact"), row => row.content)).slice(0, 5).map(item => item.row);
      const used = [...guidance, ...facts];
      store.touchMemories(used.map(row => row.id));
      const topic = [question, ...medications.map(med => med.name)].join(" ");
      return {
        memories: used.map(({ id: memoryId, kind, content }) => ({ id: memoryId, kind, content })),
        earlierReviews: settings.useHistory ? await service.searchEpisodes(topic, { limit: 2, exclude: id, excludeConversation: conversationId }) : []
      };
    }
  };
  return service;
}
