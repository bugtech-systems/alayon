// src/learning/cluster.js
// Groups pending proposals so reviewers see recurring needs, not one-offs.
// Uses embeddings when the model runtime is reachable, else word overlap.
// A cluster is "ready" for review once it has `minSize` proposals from at
// least `minSessions` different conversations (a basic poisoning guard).
import { q, nowMs } from '../db.js';

const tokens = (s) => new Set(String(s || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2));
function jaccard(a, b) {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  const union = a.size + b.size - inter;
  return union ? inter / union : 0;
}
function cosine(a, b) {
  let d = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i += 1) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? d / Math.sqrt(na * nb) : 0;
}

/**
 * @param {object} [o]
 * @param {(texts:string[]) => Promise<number[][]>} [o.embed]  embedder; omit for the default
 * @param {number} [o.minSize=3]
 * @param {number} [o.minSessions=2]
 */
export async function clusterProposals({ embed = null, minSize = 3, minSessions = 2, cosineMin = 0.82, jaccardMin = 0.5 } = {}) {
  const rows = await q(
    `SELECT id, utterance, session_id, contact_hash, cluster_id FROM ai_intent_proposals
      WHERE pick IS NULL AND status IN ('pending','ready') ORDER BY created_at ASC LIMIT 2000`);
  if (!rows.length) return { proposals: 0, clusters: 0, ready: 0, method: 'none' };

  let vectors = null; let method = 'overlap';
  const embedder = embed || (await defaultEmbedder());
  if (embedder) {
    try { vectors = await embedder(rows.map((r) => r.utterance)); method = 'embedding'; } catch { vectors = null; }
  }
  const toks = rows.map((r) => tokens(r.utterance));
  const sim = (i, j) => (vectors ? cosine(vectors[i], vectors[j]) >= cosineMin : jaccard(toks[i], toks[j]) >= jaccardMin);

  // Greedy single-pass clustering against each cluster's first member.
  const clusters = [];
  rows.forEach((r, i) => {
    const hit = clusters.find((c) => sim(c.seed, i));
    if (hit) hit.members.push(i); else clusters.push({ seed: i, members: [i] });
  });

  let ready = 0;
  const t = nowMs();
  for (const c of clusters) {
    const members = c.members.map((i) => rows[i]);
    const cid = members[0].cluster_id || `cl_${members[0].id}`;
    const sessions = new Set(members.map((m) => m.contact_hash || m.session_id || m.id)).size;
    const isReady = members.length >= minSize && sessions >= minSessions;
    if (isReady) ready += 1;
    await q(
      `UPDATE ai_intent_proposals
          SET cluster_id = $1, cluster_size = $2, distinct_sessions = $3,
              status = CASE WHEN $4 THEN 'ready' ELSE 'pending' END, updated_at = $5
        WHERE id = ANY($6::text[]) AND status IN ('pending','ready')`,
      [cid, members.length, sessions, isReady, t, members.map((m) => m.id)]);
  }
  return { proposals: rows.length, clusters: clusters.length, ready, method };
}

async function defaultEmbedder() {
  try {
    const { embedDocumentsSafe } = await import('../ai/embeddings.js');
    return async (texts) => {
      const { vectors, keptIdx } = await embedDocumentsSafe(texts);
      if (!Array.isArray(vectors) || keptIdx.length !== texts.length) throw new Error('no embeddings');
      return vectors;
    };
  } catch { return null; }
}
