'use strict';

import { embeddings } from '../ai/embeddings.js';
import { retrieveNeighbors } from '../ai/repos.js';

export default ({ register }) => {
  register({
    name: 'knowledge.search',
    description: 'Return the top grounded knowledge chunks for a query.',
    mutating: false,
    args: { query: 'string', scope: 'string' },
    async handler({ args = {} } = {}) {
      if (!args.query) return { ok: false, message: 'query required.' };
      const vec = await embeddings.embedQuery(args.query);
      const rows = await retrieveNeighbors(vec, {
        k: 8, minScore: 0.30, scope: args.scope || null,
      });
      return {
        ok: true,
        message: `Found ${rows.length} chunks.`,
        data: { chunks: rows.map((r) => ({ id: r.id, kind: r.kind, text: r.context_text || r.response_text || r.user_text, score: r.score })) },
      };
    },
  });
};