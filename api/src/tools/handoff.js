'use strict';

import { q } from '../db.js';
import { sanitizePhoneNumber } from '../utils/helpers.js';

export default ({ register }) => {
  register({
    name: 'handoff.human',
    description: 'Flag the conversation for human takeover with a reason.',
    mutating: true,
    args: { contact_number: 'phone', reason: 'string' },
    async handler({ args = {}, session } = {}) {
      const phone = sanitizePhoneNumber(args.contact_number || args.phone);
      const reason = (args.reason || '').trim();
      if (!phone || !reason) return { ok: false, message: 'contact_number and reason required.' };

      // Flag the session so the operator queue can pick it up.
      if (session?.id) {
        await q(
          `UPDATE ai_sessions
              SET awaiting = 'handoff',
                  last_stage = 'handoff',
                  metadata = jsonb_set(
                    COALESCE(metadata, '{}'::jsonb),
                    '{handoff}',
                    jsonb_build_object(
                      'reason', $1::text,
                      'contact_number', $2::text,
                      'flagged_at', (EXTRACT(EPOCH FROM NOW())*1000)::bigint
                    )
                  ),
                  updated_at = (EXTRACT(EPOCH FROM NOW())*1000)::bigint
            WHERE id = $3`,
          [reason, phone, session.id]
        );
      }

      return {
        ok: true,
        message: 'A human agent will take over shortly.',
        data: { contact_number: phone, reason, flagged: true },
      };
    },
  });
};