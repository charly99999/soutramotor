    raise exception 'Trop de demandes en attente (5 maximum). Annule ou attends la prise en charge.';
  end if;
  return new;
end;
$$;

-- Triggers d'insertion réaffirmés (au cas où l'un aurait été retiré en
-- production) : ville canonique d'abord (ordre alphabétique aaa_…),
-- puis la garde complète.
drop trigger if exists aaa_deliveries_city_canonical on public.deliveries;
create trigger aaa_deliveries_city_canonical
  before insert or update of city on public.deliveries
  for each row execute function public.deliveries_city_canonical();
drop trigger if exists deliveries_insert_guard on public.deliveries;
create trigger deliveries_insert_guard
  before insert on public.deliveries
  for each row execute function public.deliveries_insert_guard();

-- ═══ §2. Défaut tracking_token sans pgcrypto ═══════════════════════════════
-- L'ancien défaut (encode + gen_random_bytes 16 octets) était lié par
-- OID au schéma d'installation de pgcrypto : il fonctionnait, mais
-- gardait une dépendance invisible sur le chemin de création. Même
-- format : 32 hexadécimaux.
alter table public.deliveries
  alter column tracking_token
  set default replace(gen_random_uuid()::text, '-', '');

-- Réaffirmations rang 15 (contrat) : helpers purs accordés, variantes
-- internes d'éligibilité fermées aux rôles API.
grant execute on function public.soutra_strip_accents(text)
  to authenticated, service_role;
grant execute on function public.soutra_normalize_name(text)
  to authenticated, service_role;
revoke all on function public.soutra_courier_can_accept_internal(uuid)
  from public, anon, authenticated;
revoke all on function public.soutra_courier_can_take_delivery_internal(
  uuid, uuid) from public, anon, authenticated;

-- ═══ Enregistrement du rang 17 (toute fin, après succès de tout) ══════════
insert into public.schema_migrations (name, rank)
values ('migration_rang17_2026-12-15.sql', 17)
on conflict (name) do update set rank = excluded.rank;

-- ═══ §3. Contrôles finaux (à lire après application) ═══════════════════════
-- rang_17_enregistre = true, garde_sans_pgcrypto = true,
-- defaut_sans_pgcrypto = true, fonctions_restantes_gen_random_bytes = 0.
-- pgcrypto_schema est informatif : 'extensions' confirme la cause.
select
  exists (select 1 from public.schema_migrations
           where name = 'migration_rang17_2026-12-15.sql'
             and rank = 17) as rang_17_enregistre,
  (select position('gen_random_bytes(' in prosrc) = 0
     from pg_proc
    where pronamespace = 'public'::regnamespace
      and proname = 'deliveries_insert_guard') as garde_sans_pgcrypto,
  (select position('gen_random_bytes' in
             pg_get_expr(adbin, adrelid)) = 0
     from pg_attrdef
    where adrelid = 'public.deliveries'::regclass
      and adnum = (select attnum from pg_attribute
                    where attrelid = 'public.deliveries'::regclass
                      and attname = 'tracking_token'))
    as defaut_sans_pgcrypto,
  (select count(*) from pg_proc
    where pronamespace = 'public'::regnamespace
      and prosrc like '%gen_random_bytes(%')
    as fonctions_restantes_gen_random_bytes,
  (select extnamespace::regnamespace::text from pg_extension
    where extname = 'pgcrypto') as pgcrypto_schema;

-- ═══════════════════════════════════════════════════════════════════════════
-- Fin rang 17. Aucune republication d'app, aucun redéploiement d'Edge
-- Function : le contrat est inchangé, seule la génération interne du
-- code/jeton change de source d'aléa. Après application : créer une
-- vraie demande depuis l'app (client) et vérifier code 6 chiffres +
-- offre dispatch — c'est le test qui échouait le 15 déc. à 00h03.
-- ═══════════════════════════════════════════════════════════════════════════
