# Edge Function unit tests

deno test --allow-env supabase/functions/_tests

(`--allow-env`: blood.test.ts imports bloodParse.ts -> aiCore.ts -> demoSafe.ts -> supabase.ts, which reads SUPABASE_URL at load.)
