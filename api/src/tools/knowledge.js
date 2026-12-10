'use strict';

import { embeddings } from '../ai/embeddings.js';
import { retrieveNeighbors } from '../ai/repos.js';

export default ({ register }) => {
  register({
    name: 'knowledge.search',
    description: 'Return the top grounded knowledge chunks for a query.',
    mutating: false,
    args: { query: 'string', scope: 'string' },
    async handler({ args = {}, text = '' } = {}) {
      // A procedure step or direct call may not pass a query: search the customer's own words.
      const query = String(args.query || text || '').trim();
      if (!query) return { ok: false, message: 'Nothing to search for: no query and no customer message.' };
      const vec = await embeddings.embedQuery(query);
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