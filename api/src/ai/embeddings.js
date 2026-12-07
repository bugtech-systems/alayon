import { OllamaEmbeddings } from '@langchain/ollama';
import { config } from '../config.js';

export const embeddings = new OllamaEmbeddings({
  // Keep LangChain embeddings on the same Ollama host/model as the native
  // RAG path. Mixing localhost/mxbai with the configured nomic model creates
  // incompatible vectors and makes retrieval silently meaningless.
  baseUrl: config.ollama?.host || config.ollamaBaseUrl,
  model: config.embedModel || config.ollama?.embedModel || 'nomic-embed-text',
});

// ── input normalization ─────────────────────────────────────
// Accepts: string, number, boolean, Array<...>, LangChain Document,
//          { pageContent|text|content|message }, or anything with toString.
// Rejects: null/undefined/empty → returns '' so caller can decide.
export function toEmbedString(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(toEmbedString).filter(Boolean).join('\n');
  if (typeof v === 'object') {
    return (
      v.pageContent ??
      v.text ??
      v.content ??
      v.message ??
      v.query ??
      v.input ??
      ''
    ) || '';
  }
  return String(v);
}

function assertNonEmpty(label, str) {
  if (!str || str.trim() === '') {
    const err = new Error(`[embeddings] ${label} is empty after normalization`);
    err.code = 'EMPTY_EMBED_INPUT';
    throw err;
  }
}

// ── safe query embed ────────────────────────────────────────
// Returns: number[] | null  (null on empty input — caller should fall back)
export async function embedQuerySafe(raw) {
  const q = toEmbedString(raw).trim();
  if (!q) {
    console.warn('[embeddings] embedQuerySafe: empty input, returning null');
    return null;
  }
  try {
    return await embeddings.embedQuery(q);
  } catch (err) {
    console.error('[embeddings] embedQuerySafe failed', {
      type: typeof raw,
      isArray: Array.isArray(raw),
      preview: q.slice(0, 120),
      status_code: err?.status_code,
      message: err?.message,
    });
    throw err;
  }
}

// ── safe docs embed ─────────────────────────────────────────
// Returns: number[][]  (aligned with the filtered input array)
export async function embedDocumentsSafe(rawDocs) {
  const arr = Array.isArray(rawDocs) ? rawDocs : [rawDocs];
  const docs = arr.map(toEmbedString).map((s) => s.trim());
  const kept = [];
  const keptIdx = [];
  docs.forEach((d, i) => {
    if (d) { kept.push(d); keptIdx.push(i); }
  });
  if (kept.length === 0) {
    console.warn('[embeddings] embedDocumentsSafe: no non-empty docs');
    return { vectors: [], keptIdx };
  }
  try {
    const vectors = await embeddings.embedDocuments(kept);
    return { vectors, keptIdx };
  } catch (err) {
    console.error('[embeddings] embedDocumentsSafe failed', {
      count: kept.length,
      firstPreview: kept[0]?.slice(0, 120),
      status_code: err?.status_code,
      message: err?.message,
    });
    throw err;
  }
}
