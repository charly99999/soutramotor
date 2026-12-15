-- SOUTRAMOTOR: active pg_net for asynchronous delivery-offer webhooks.
-- Supabase creates the dedicated net schema for this extension.
create extension if not exists pg_net;
