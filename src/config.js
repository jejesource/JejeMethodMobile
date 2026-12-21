// Public client configuration for JejeMethod Mobile.
// Only public values live here (same Supabase URL + anon key already shipped
// in the desktop app). Secrets (TIKQUICK API key, Discord client secret) stay
// inside Supabase Edge Functions.

export const SUPABASE_URL = 'https://dqntdxnoumjwqaiktlxb.supabase.co';
export const SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRxbnRkeG5vdW1qd3FhaWt0bHhiIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODk0MDkxNjgsImV4cCI6MjEwNDk4NTE2OH0.EAArJYC2656wPe8G6YocSKTnHaMQvTuVaIvX2fZ-jAs';

export const FUNCTIONS_BASE = `${SUPABASE_URL}/functions/v1`;

export const PLANS_URL = 'https://www.jejeinfo.xyz/';
export const SUPPORT_URL = 'https://discord.gg/H2hyECaDXA';

export const APP_VERSION = '1.0.0';

// TIKQUICK API servers (public endpoints; the API key never reaches the client).
export const PASSPORT_BASE = 'https://api.tikqcapi.site';
export const PS_BASE = 'https://byte.tikqcapi.site';
export const PS_BACKUP_BASES = ['https://ps.tikquick.online', 'https://tqps.exliatycl.online'];
export const ENCODER_SERVERS = {
  vapi: 'https://vapi.tikqcapi.site',
  vapi2: 'https://vapi2.tikqcapi.site',
};

// Encoder (Optimize) upload chunk size and direct-patch tuning.
export const ENC_CHUNK_BYTES = 5 * 1024 * 1024;
export const PS_CHUNK_BYTES = 20 * 1024 * 1024;
export const PS_CHUNK_CONCURRENCY = 2;
export const PS_CHUNK_RETRIES = 5;
export const ENC_CHUNK_RETRIES = 5;

// API limits from the TIKQUICK docs.
export const MAX_OPTIMIZE_BYTES = 1500 * 1024 * 1024; // Optimize route up to 1.5 GB
export const DIRECT_MAX_BYTES = 300 * 1024 * 1024; // safe direct-patch fallback limit
export const MAX_PATCH_BYTES = 400 * 1024 * 1024; // PS patch server limit
