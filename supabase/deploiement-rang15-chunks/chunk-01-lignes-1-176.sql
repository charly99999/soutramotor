-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Migration rang 15 : correctifs bloquants audit final
-- (14 déc. 2026, soir)
-- ═══════════════════════════════════════════════════════════════════════════
-- Applicable UNIQUEMENT après la chaîne canonique 1 → 14
-- (migration_audit_final_2026-12-14.sql en dernier). Voir
-- supabase/ORDRE_MIGRATIONS.md. Idempotente : réapplicable telle quelle
-- tant qu'aucun rang supérieur n'est enregistré (déploiement en chunks
-- interrompu = réappliquer CE fichier depuis le début, jamais un ancien).
-- Le rang 15 n'est enregistré qu'en TOUTE FIN de fichier, après
-- vérification des prérequis (§0) et succès de toutes les sections.
--
-- ─── C2 : création de course cassée en écriture directe ───────────────────
-- Le rang 14 a révoqué soutra_strip_accents(text) à authenticated
-- (migration_audit_final_2026-12-14.sql:209-211) alors que des triggers
-- NON security definer l'appellent indirectement en écriture directe de
-- l'app : deliveries_city_canonical → soutra_canonical_city →
-- soutra_normalize_city → soutra_strip_accents (idem
-- protect_courier_columns, couriers_insert_guard). Un trigger
-- security invoker s'exécute avec les droits de l'appelant : l'INSERT
-- direct dans deliveries (création de course par le client) échouait
-- donc en « permission denied for function soutra_strip_accents ».
-- Correctif §1 : grant execute à authenticated sur les helpers PURS
-- (aucun accès table, aucune donnée : strip_accents, normalize_name,
-- et réaffirmation des autres helpers purs déjà accordés). Accorder un
-- helper pur n'ouvre rien : il ne lit ni n'écrit quoi que ce soit.
--
-- ─── C1 : drapeau de confiance GUC qui survit à la RPC ────────────────────
-- Avant ce fichier, soutra_is_trusted() croyait le GUC de transaction
-- « soutra.trusted » posé par les RPC (set_config(..., true)) et jamais
-- remis à false. Dans une même transaction regroupant une fonction et
-- une mutation — cas réel : une requête GraphQL pg_graphql avec p. ex.
-- courierHeartbeat + update profiles, ou tout client SQL multi-
-- instructions — le drapeau restait actif après le retour de la RPC et
-- les triggers de protection étaient neutralisés pour l'écriture
-- directe suivante : update profiles set is_admin = true accepté,
-- prix/code de livraison modifiables, etc. (prouvé par sondes en rôle
-- authenticated).
--
-- Mécanisme retenu (§2) — non posable par l'appelant, compatible
-- PostgREST et pg_graphql, sans réécrire les ~35 RPC qui posent encore
-- le GUC (leurs set_config deviennent simplement sans effet) :
--   • soutra_is_trusted() (SECURITY INVOKER, impératif) ne lit PLUS le
--     GUC. Elle vaut vrai ssi l'écriture ne vient pas directement d'un
--     rôle API : current_user hors ('anon','authenticated') — c'est le
--     cas dans toute RPC/trigger SECURITY DEFINER (current_user =
--     propriétaire, postgres), en service_role, en SQL Editor et en
--     pg_cron — ou si l'appelant est admin. En écriture directe
--     PostgREST/GraphQL, current_user vaut toujours 'authenticated'
--     (ou 'anon'), même juste après une RPC dans la même transaction :
--     les triggers protect_* s'appliquent donc toujours.
--   • Les helpers d'éligibilité (courier_can_accept, dossier complet,
--     abonnement utilisable, en ligne, refus non levé, can_take) ne
--     doivent PAS hériter de cette confiance : appelés directement par
--     un authenticated, ils sont SECURITY DEFINER, donc current_user y
--     vaut postgres. Leur garde (soutra_helper_allowed, §3) est donc
--     explicite et sans GUC ni current_user : soi-même, admin,
--     service_role, ou absence de JWT (SQL Editor / pg_cron).
--   • Le dispatch, seul appelant interne légitime « pour les autres »
--     déclenché par un authenticated non-admin, passe par des variantes
--     internes *_internal (§3) révoquées à anon ET authenticated :
--     seul le propriétaire (fonctions SECURITY DEFINER) et
--     service_role peuvent les exécuter. Même transaction ou non, un
--     appelant API ne peut pas les atteindre.
--   • Remettre le GUC à false en fin de chaque RPC a été écarté :
--     ~35 RPC à réécrire, retours anticipés et appels imbriqués
--     (une RPC interne remettant à false casserait l'appelante), et le
--     drapeau resterait posable par quiconque peut appeler set_config.
--     Ici, le drapeau ne sert plus à rien : le poser ne donne rien.
--
-- ─── pg_graphql ───────────────────────────────────────────────────────────
-- L'app n'utilise que PostgREST (aucun appel GraphQL dans src/ ni dans
-- les Edge Functions). §5 tente de désactiver pg_graphql en SQL, de
-- façon sûre et idempotente : revoke des droits d'exécution de
-- graphql.resolve / graphql_public.graphql à anon/authenticated si ces
-- objets existent, sans DROP EXTENSION (sur Supabase, pg_graphql est
-- géré par la plateforme : DROP EXTENSION peut échouer ou être
-- réinstallé, et casserait tout client GraphQL éventuel ; la révocation
-- des droits ferme l'endpoint pour les rôles API sans toucher à
-- l'extension). Défense en profondeur seulement : même si GraphQL
-- restait ouvert, §2 ferme la faille C1. À confirmer côté Dashboard
-- (Database → Extensions / API Settings) après déploiement.
--
-- ─── CONTRAT ──────────────────────────────────────────────────────────────
-- Aucun changement de signature RPC ni de retour pour l'app : mêmes
-- noms, mêmes arguments, mêmes grants publics. Nouvelles fonctions
-- internes *_internal : non appelables par l'app, ne pas les utiliser
-- côté client. Aucune republication d'app ni redéploiement d'Edge
-- Function requis par ce fichier.
-- ═══════════════════════════════════════════════════════════════════════════

-- ═══ §0. Prérequis : vérifier AVANT tout, enregistrer le rang 15 à la fin ═
do $$
declare
  v_max_rank integer;
  v_missing text;
begin
  if to_regclass('public.schema_migrations') is null then
    raise exception
      'Prérequis rang 15 absent : registre public.schema_migrations introuvable. Appliquer la chaîne 1 à 14 (voir supabase/ORDRE_MIGRATIONS.md, procédure de réparation du registre) avant ce fichier.';
  end if;
  select coalesce(max(rank), 0) into v_max_rank
    from public.schema_migrations;
  if v_max_rank > 15 then
    raise exception
      'Migration migration_rang15_2026-12-14.sql (rang 15) déjà dépassée (rang % appliqué) : réapplication interdite, voir supabase/ORDRE_MIGRATIONS.md',
      v_max_rank;
  end if;
  -- Les 14 rangs précédents doivent être enregistrés sous leur nom exact.
  select string_agg(expected.name, ', ') into v_missing
    from (values
      ('schema.sql', 1),
      ('migration_v4.sql', 2),
      ('migration_securite.sql', 3),
      ('migration_saspay.sql', 4),
      ('migration_expiration_15min.sql', 5),
      ('migration_corrections_2026-12-14.sql', 6),
      ('migration_validation_avant_paiement.sql', 7),
      ('migration_validation_ia.sql', 8),
      ('migration_dispatch_yango.sql', 9),
      ('migration_piece_recto_verso.sql', 10),
      ('migration_reparation_privileges.sql', 11),
      ('migration_sans_validation_manuelle_abonnement.sql', 12),
      ('migration_corrections_finales_2026-12-14.sql', 13),
      ('migration_audit_final_2026-12-14.sql', 14)
    ) as expected(name, rank)
   where not exists (
     select 1 from public.schema_migrations m
      where m.name = expected.name and m.rank >= expected.rank);
  if v_missing is not null then
    raise exception
      'Prérequis rang 15 incomplets : migrations non enregistrées (%) — appliquer la chaîne 1 à 14 dans l''ordre, ou suivre la procédure de réparation du registre dans supabase/ORDRE_MIGRATIONS.md. Rang 15 NON enregistré.',
      v_missing;
  end if;
  if exists (select 1 from public.schema_migrations
              where rank = 15
                and name <> 'migration_rang15_2026-12-14.sql') then
    raise exception
      'Registre incohérent : un autre fichier occupe déjà le rang 15. Voir la procédure de réparation dans supabase/ORDRE_MIGRATIONS.md.';
  end if;
  -- Objets indispensables des rangs précédents (le registre seul ne
  -- suffit pas : un registre réparé à la main sans les objets doit
  -- échouer ici).
  if to_regclass('public.deliveries') is null
     or to_regclass('public.couriers') is null
     or to_regclass('public.profiles') is null
     or to_regclass('public.subscriptions') is null
     or to_regprocedure('public.soutra_strip_accents(text)') is null
     or to_regprocedure('public.soutra_normalize_name(text)') is null
     or to_regprocedure('public.soutra_is_trusted()') is null
     or to_regprocedure('public.soutra_helper_allowed(uuid)') is null
     or to_regprocedure('public.courier_heartbeat()') is null
     or to_regprocedure('public.soutra_dispatch_pending_deliveries()') is null
     or to_regprocedure('public.courier_can_take_delivery(uuid,uuid)') is null
     or to_regprocedure('public.courier_can_accept(uuid)') is null then
    raise exception
      'Prérequis rang 15 incomplets : objets des migrations 1 à 14 absents (tables/helpers/RPC). Appliquer la chaîne complète dans l''ordre. Rang 15 NON enregistré.';
  end if;
  -- Le mécanisme §2 repose sur current_user = propriétaire dans les
  -- fonctions SECURITY DEFINER. Si une RPC de confiance appartenait à
  -- anon/authenticated, la confiance d'écriture serait fausse dans les
  -- deux sens : refuser plutôt que déployer un mécanisme cassé.
  if exists (
    select 1
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      join pg_roles r on r.oid = p.proowner
     where n.nspname = 'public'
       and p.prosecdef
       and r.rolname in ('anon', 'authenticated')) then
    raise exception
      'Prérequis rang 15 : une fonction SECURITY DEFINER de public appartient à anon/authenticated. Le mécanisme de confiance du rang 15 (current_user) exige un propriétaire serveur (postgres). Corriger le propriétaire avant ce fichier. Rang 15 NON enregistré.';
  end if;
end;
$$;

