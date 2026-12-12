import { config } from './config.js';
import { pool } from './db.js';
import { log } from './logger.js';
import { createApp } from './app.js';

import { ensureDefaultTenantMapping, loadTenantStores } from './pos/tenants.js';

// Which POS store each AI tenant works in. Reloaded every minute so a store provisioned
// by another API process is picked up.
async function refreshTenantStores() {
  try { await loadTenantStores(); } catch (e) { log.warn('[pos] could not load tenant stores:', e.message); }
  try {
    const { loadAgentAccounts } = await import('./pos/agentAccounts.js');
    const n = await loadAgentAccounts();
    if (n) log.info('[pos] loaded', n, 'new or changed store agent account(s)');
  } catch (e) { log.warn('[pos] could not load store agent accounts:', e.message); }
}
await ensureDefaultTenantMapping().catch((e) => log.warn('[pos] default tenant mapping:', e.message));
await refreshTenantStores();
setInterval(refreshTenantStores, 60_000).unref();

const app = createApp();
const server = app.listen(config.port, () => {
  log.info(`[alayon-ai] listening on :${config.port}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    log.info(`${sig} received, shutting down`);
    server.close();
    await pool.end().catch(() => {});
    process.exit(0);
  });
}
