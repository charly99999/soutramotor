-- SOUTRAMOTOR : coffre de secrets serveur pour les fonctions Edge
-- Applique le 20/12/2026. La valeur VAPID n'est pas dans ce fichier : elle a ete creee dans vault.secrets.

create or replace function public.get_server_secret(p_name text)
returns text
language sql
stable
security definer
set search_path = ''
as $fn$
  select decrypted_secret::text from vault.decrypted_secrets where name = p_name limit 1;
$fn$;

revoke all on function public.get_server_secret(text) from public, anon, authenticated;
grant execute on function public.get_server_secret(text) to service_role;
