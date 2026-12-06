// Supabase project (Project Settings > API). The anon/publishable key is NOT secret; the database is locked down
// by supabase/schema.sql so it can only be used to call the check-in functions after a Google sign-in.
export const SUPABASE_URL = 'https://ewmvqywiiqlzyrexcugz.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable_2LAkRQU8WnI2l-IT8zZN9A_c2LPf_Pw';
export const EVENT_CODE = 'Josh26';
// Ed25519 PUBLIC key printed by `npm run keys` (not secret).
export const PUBLIC_KEY = 'wmSuLYExh_bOlQfrHk3GrcQPFOyNLfurF7jFgsQ7BrU';
export const ALLOWED_DOMAIN = ''; // sign-in hint only; the real restriction is is_operator() in supabase/schema.sql
export const GATES = Array.from({ length: 12 }, (_, i) => `G${i + 1}`);
