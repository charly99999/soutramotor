-- ═══ GARDE D'ORDRE (ajoutée 2026-12-14, corrections finales) ═════════════
-- Ne jamais réappliquer ce fichier (rang 5) après une migration de rang
-- supérieur : cela régresserait silencieusement les protections récentes
-- (activation manuelle rouverte, code/téléphone relisibles, index 1-course
-- recréé...). Voir supabase/ORDRE_MIGRATIONS.md.
do $$
declare
  v_max_rank integer;
begin
  if to_regclass('public.schema_migrations') is not null then
    execute 'select coalesce(max(rank), 0) from public.schema_migrations'
      into v_max_rank;
    if v_max_rank > 5 then
      raise exception
        'Migration migration_expiration_15min.sql (rang 5) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
        v_max_rank;
    end if;
  end if;
end;
$$;

-- ═══════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Expiration automatique des demandes sans livreur
-- Décision Marc, 14 déc. 2026 : une demande « en_attente » qu'aucun
-- livreur n'a acceptée après 15 minutes expire automatiquement.
-- Elle ne doit jamais rester des heures ou des jours (commande
-- fantôme « Bateau » du 12 déc.). Le client garde le choix
-- d'annuler pendant l'attente et peut relancer après expiration.
--
-- Statut : l'enum delivery_status n'a pas de valeur « expiree » ;
-- on passe donc en « annulee » avec le motif d'expiration dans
-- admin_close_reason (closed_by_admin reste false : ce n'est pas
-- une clôture admin). L'app reconnaît ce motif exact pour afficher
-- « Aucun livreur n'a accepté dans les 15 minutes. Ta demande a
-- expiré. » + bouton « Relancer la demande ».
-- Jamais touchées : les demandes acceptées / récupérées / en route
-- / livrées, quel que soit leur âge.
--
-- Déclenchement, par ordre de préférence :
--   1. pg_cron toutes les minutes (tenté ci-dessous, sans échec si
--      l'extension n'est pas disponible sur le plan) ;
--   2. l'app appelle la RPC à chaque chargement/refresh (filet).
-- À appliquer dans Supabase → SQL Editor (projet SOUTRAMOTOR).
-- ═══════════════════════════════════════════════════════════════════

create or replace function public.expire_stale_deliveries()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  -- Fonction de confiance : autorise l'écriture du motif malgré le
  -- trigger deliveries_protect (même drapeau que les autres RPC).
  perform set_config('soutra.trusted', 'true', true);

  update public.deliveries
     set status = 'annulee',
         admin_close_reason =
           'Expiration automatique : aucun livreur n’a accepté dans les 15 minutes.'
   where status = 'en_attente'
     and courier_id is null
     and created_at < now() - interval '15 minutes';

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.expire_stale_deliveries() from public;
grant execute on function public.expire_stale_deliveries() to authenticated;

-- pg_cron : expiration chaque minute même si personne n'ouvre l'app.
-- Bloc protégé : si l'extension n'est pas disponible (plan gratuit
-- selon les cas), la migration réussit quand même et l'app reste le
-- filet via l'appel RPC à chaque chargement.
do $$
begin
  create extension if not exists pg_cron;
  -- Remplace un éventuel job du même nom (idempotent).
  perform cron.unschedule(jobid)
    from cron.job
   where jobname = 'soutramotor-expire-stale-deliveries';
  perform cron.schedule(
    'soutramotor-expire-stale-deliveries',
    '* * * * *',
    'select public.expire_stale_deliveries()'
  );
exception
  when others then
    raise notice 'pg_cron indisponible (%) : expiration via l''app uniquement.', sqlerrm;
end;
$$;

-- Nettoyage immédiat des éventuelles demandes déjà périmées.
select public.expire_stale_deliveries() as demandes_expirees_maintenant;
