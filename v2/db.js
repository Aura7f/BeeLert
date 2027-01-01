// Supabase (new-portal DB) client, default public schema.
// Feature modules use getClient() and fall back to local JSON / in-memory
// state when unconfigured, so local dev works before the portal DB is wired.
const config = require('./config');

let client = null;
let tried = false;

function getClient() {
  if (tried) return client;
  tried = true;
  const { url, key } = config.supabase;
  if (!url || !key) {
    console.log('[DB] Supabase not configured (SUPABASE_URL/SUPABASE_KEY empty) - local fallback mode');
    return null;
  }
  try {
    const { createClient } = require('@supabase/supabase-js');
    const options = { auth: { persistSession: false } };
    if (typeof globalThis.WebSocket === 'undefined') {
      try {
        const ws = require('ws');
        globalThis.WebSocket = ws;
        options.realtime = { transport: ws };
      } catch { /* realtime unused */ }
    }
    client = createClient(url, key, options);
    console.log(`[DB] Supabase client ready (${projectHost() || 'unknown project'})`);
  } catch (err) {
    console.error('[DB] Supabase init failed:', err.message);
    client = null;
  }
  return client;
}

const isConfigured = () => Boolean(config.supabase.url && config.supabase.key);

// Supabase project host (no secrets) so logs /health show which DB is in
// use -- e.g. the Aura portal project vs the legacy BeeLert-only project.
function projectHost() {
  try { return new URL(config.supabase.url).host; } catch { return null; }
}

// Cheap health probe used by /health and /status.
async function ping() {
  if (!isConfigured()) return { configured: false, connected: false, project: null, latencyMs: null, lastChecked: new Date().toISOString(), error: 'not configured' };
  const started = Date.now();
  try {
    const c = getClient();
    const { error } = await c.from('daily_reminders').select('id', { count: 'exact', head: true }).limit(1);
    if (error) throw error;
    return { configured: true, connected: true, project: projectHost(), latencyMs: Date.now() - started, lastChecked: new Date().toISOString(), error: null };
  } catch (err) {
    return { configured: true, connected: false, project: projectHost(), latencyMs: Date.now() - started, lastChecked: new Date().toISOString(), error: err.message };
  }
}

module.exports = { getClient, isConfigured, ping };
