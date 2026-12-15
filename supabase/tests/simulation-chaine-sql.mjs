// SOUTRAMOTOR — Simulation de la chaîne SQL complète (1 -> 17) sur
// PostgreSQL embarqué (PGlite), avec scénarios comportementaux de
// l'audit final : preuve SasPay exacte, sessions terminales, crédit
// différé, refus admin non contournable, nom modifié, dispatch par
// vagues, GPS, promo, rate-limit durable, et sondes rang 15 en rôle
// authenticated réel (SET ROLE, pas propriétaire) : insert delivery
// direct OK (C2), heartbeat + update is_admin / prix / code dans la
// même transaction REFUSÉS (C1), helpers d'éligibilité d'autrui fermés,
// dispatch interne fonctionnel, pg_graphql fermé aux rôles API.
// Rang 17 : pgcrypto pré-installé dans le schéma `extensions` comme sur
// Supabase (voir bootstrap) + insert commande EXACT de l'app et toutes
// les écritures directes de l'app en authenticated.
//
// Prérequis (hors dépendances de l'app, à installer ponctuellement) :
//   npm install --no-save @electric-sql/pglite
// Lancer depuis la racine du dépôt :
//   node supabase/tests/simulation-chaine-sql.mjs
// Aucune connexion à la production : base éphémère en mémoire, rôles
// Supabase et auth.uid()/auth.role() simulés.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

let PGlite, pgcrypto;
try {
  ({ PGlite } = await import('@electric-sql/pglite'));
  ({ pgcrypto } = await import('@electric-sql/pglite/contrib/pgcrypto'));
} catch {
  console.error(
    'PGlite absent : lancer d\'abord ' +
    '`npm install --no-save @electric-sql/pglite` à la racine du dépôt.');
  process.exit(2);
}
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..') + '/';
const CHAIN = [
  'schema.sql','migration_v4.sql','migration_securite.sql','migration_saspay.sql',
  'migration_expiration_15min.sql','migration_corrections_2026-12-14.sql',
  'migration_validation_avant_paiement.sql','migration_validation_ia.sql',
  'migration_dispatch_yango.sql','migration_piece_recto_verso.sql',
  'migration_reparation_privileges.sql',
  'migration_sans_validation_manuelle_abonnement.sql',
  'migration_corrections_finales_2026-12-14.sql',
  'migration_audit_final_2026-12-14.sql',
  'migration_rang15_2026-12-14.sql',
  'migration_rang16_2026-12-14.sql',
  'migration_rang17_2026-12-15.sql',
];
const db = new PGlite({ extensions: { pgcrypto } });
await db.exec(`
  create role anon; create role authenticated;
  create role service_role bypassrls; -- comme sur Supabase
  create role supabase_admin;
  create schema auth;
  create table auth.users (id uuid primary key, email text);
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
  create function auth.role() returns text language sql stable as
    $$ select nullif(current_setting('test.role', true), '') $$;
  grant usage on schema public to anon, authenticated, service_role;
  -- Comme sur Supabase : auth.uid()/auth.role() exécutables par les
  -- rôles API (soutra_is_trusted security invoker les appelle).
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid(), auth.role()
    to anon, authenticated, service_role;
  create publication supabase_realtime;
  -- pg_graphql simulé (présent sur Supabase, absent de PGlite) : le
  -- rang 15 §5 doit fermer ses points d'entrée aux rôles API.
  create schema graphql; create schema graphql_public;
  create function graphql.resolve() returns text language sql
    as $$ select 'x' $$;
  create function graphql_public.graphql() returns text language sql
    as $$ select 'x' $$;
  grant usage on schema graphql, graphql_public to anon, authenticated;
  grant execute on function graphql.resolve(), graphql_public.graphql()
    to anon, authenticated;
  -- FIDÉLITÉ PRODUCTION (rang 17) : sur Supabase, pgcrypto est
  -- pré-installé dans le schéma extensions, donc les
  -- create extension if not exists pgcrypto de la chaîne sont no-op.
  -- Sans ceci, PGlite installe pgcrypto dans public et masque le bug
  -- du 15 déc. 2026 (gen_random_bytes hors search_path de la garde
  -- d'insertion -> 42883 à chaque création de course en prod).
  create schema extensions;
  grant usage on schema extensions to anon, authenticated, service_role;
  create extension pgcrypto with schema extensions;
`);
// Session d'application des migrations comme le SQL Editor Supabase :
// search_path inclut extensions (les migrations passent), mais les
// fonctions à search_path figé (= public) ne le voient pas à
// l'exécution — c'est exactement l'écart qui a cassé la production.
await db.exec(`set search_path = public, extensions`);
for (const name of CHAIN) await db.exec(readFileSync(ROOT + name, 'utf8'));
// réapplication rang 17 (idempotence à sa place)
await db.exec(readFileSync(ROOT + CHAIN[16], 'utf8'));
await db.exec(`set search_path = public`);
console.log('OK chaîne 1-17 + réapplication 17 (pgcrypto dans extensions)');
// Le drapeau trusted posé en session par les migrations ne doit pas
// fuiter dans les scénarios (en prod, chaque requête PostgREST est neuve ;
// depuis le rang 15 il est de toute façon ignoré par soutra_is_trusted).
await db.exec(`select set_config('soutra.trusted','',false)`);

let pass = 0, fail = 0;
function check(label, cond, extra = '') {
  if (cond) { pass++; console.log('ok -', label); }
  else { fail++; console.log('ÉCHEC -', label, extra); }
}
const q = async (sql, params) => (await db.query(sql, params)).rows;
const one = async (sql, params) => (await q(sql, params))[0];
const setUid = async (uid, role = 'authenticated') =>
  db.exec(`select set_config('test.uid','${uid ?? ''}',false),
                  set_config('test.role','${role}',false)`);

const ADMIN = '11111111-1111-1111-1111-111111111111';
const C1 = '22222222-2222-2222-2222-222222222222';
const C2 = '33333333-3333-3333-3333-333333333333';
const CLIENT = '44444444-4444-4444-4444-444444444444';
await db.exec(`
  insert into auth.users values ('${ADMIN}','a@x.ci'),('${C1}','c1@x.ci'),
    ('${C2}','c2@x.ci'),('${CLIENT}','cl@x.ci');
  insert into public.profiles (id, phone, name, role, is_admin) values
    ('${ADMIN}','+2250700000001','Admin Marc','admin',true),
    ('${C1}','+2250700000002','Konan Marc','courier',false),
    ('${C2}','+2250700000003','Traoré Aïcha','courier',false),
    ('${CLIENT}','+2250700000004','Client Test','client',false);
  insert into public.couriers
    (id, plate, city, zone, photo_url, id_card_url, id_card_back_url,
     verified, verification_status)
  values
    ('${C1}','1234 AB 01','BOUAKE','','data:image/jpeg;base64,AAA',
     'data:image/jpeg;base64,BBB','data:image/jpeg;base64,CCC',true,'valide_admin'),
    ('${C2}','5678 CD 02','Abidjan','','data:image/jpeg;base64,DDD',
     'data:image/jpeg;base64,EEE','data:image/jpeg;base64,FFF',false,'en_attente');
`);
await db.exec(`select set_config('test.uid','${ADMIN}',false),
                      set_config('test.role','authenticated',false)`);
await db.exec(`select public.admin_verify_courier('${C1}', true)`);
let r = await one(`select plate, city, referral_code from public.couriers where id='${C1}'`);
check('plaque normalisée à l\'insertion', r.plate === '1234AB01', r.plate);
check('ville canonique à l\'insertion', r.city === 'Bouaké', r.city);
check('code parrain aléatoire non dérivé',
  r.referral_code.startsWith('SOUTRA-') &&
  r.referral_code !== 'SOUTRA-' + C1.replaceAll('-','').slice(0,8).toUpperCase(),
  r.referral_code);
r = await one(`select public.soutra_price_floor(10,'standard') f,
                      public.soutra_price_floor(10,'urgent') u`);
check('plancher 10km = 1500/2250', r.f === 1500 && r.u === 2250, JSON.stringify(r));

// ── SasPay : preuve exacte, expired acceptée, refunded refusée ──
await setUid(null, 'service_role');
await db.exec(`
  insert into public.saspay_sessions (session_id, courier_id, amount, currency, status)
  values ('sess-expired','${C1}',2000,'XOF','expired'),
         ('sess-refunded','${C1}',2000,'XOF','refunded'),
         ('sess-pending','${C1}',2000,'XOF','pending');
  update public.saspay_sessions
     set terminal_status='expired', terminal_verified_at=now(),
         terminal_source='test' where session_id='sess-expired';
`);
r = await one(`select public.saspay_mark_session_paid('sess-expired','REF1',1999,'XOF') v`);
check('montant événement != session refusé', r.v.reason === 'amount_or_currency_mismatch', JSON.stringify(r.v));
r = await one(`select public.saspay_mark_session_paid('sess-expired','REF1',2000,'EUR') v`);
check('devise différente refusée', r.v.reason === 'amount_or_currency_mismatch');
r = await one(`select public.saspay_mark_session_paid('sess-expired','REF1',2000,'XOF') v`);
check('session expired + paiement prouvé => activé', r.v.activated === true, JSON.stringify(r.v));
r = await one(`select status, amount, currency, terminal_status from public.saspay_sessions where session_id='sess-expired'`);
check('preuve amount/currency non écrasée, trace terminale conservée',
  r.status === 'paid' && Number(r.amount) === 2000 && r.currency === 'XOF' && r.terminal_status === 'expired');
r = await one(`select public.saspay_mark_session_paid('sess-expired','REF1',2000,'XOF') v`);
check('doublon même référence', r.v.duplicate === true, JSON.stringify(r.v));
r = await one(`select public.saspay_mark_session_paid('sess-refunded','REF2',2000,'XOF') v`);
check('session refunded refusée', r.v.reason === 'session_refunded_no_activation');
r = await one(`select public.saspay_expire_stale_pending('${C1}',0) n`);
check('expire_stale_pending no-op', r.n === 0);
r = await one(`select status from public.saspay_sessions where session_id='sess-pending'`);
check('pending jamais expirée sans preuve SasPay', r.status === 'pending');
r = await one(`select public.saspay_mark_session_terminal('sess-pending','PAID','test') v`);
check('mark_terminal refuse statut non terminal', r.v.marked === false);
r = await one(`select public.saspay_mark_session_terminal('sess-pending','EXPIRED','test') v`);
check('mark_terminal expired vérifié', r.v.marked === true && r.v.status === 'expired');
r = await one(`select public.cleanup_saspay_sessions() v`);
r = await one(`select count(*)::int n from public.saspay_sessions where session_id='sess-pending'`);
check('cleanup conserve les sessions terminales', r.n === 1);

// ── Plafond 400j + crédit différé, jamais raccourci ──
await db.exec(`update public.subscriptions
  set ends_at = now() + interval '390 days', deferred_days = 0
  where courier_id='${C1}'`);
await db.exec(`insert into public.saspay_sessions (session_id, courier_id, amount, currency, status)
  values ('sess-cap','${C1}',2000,'XOF','pending')`);
r = await one(`select public.saspay_mark_session_paid('sess-cap','REFCAP',2000,'XOF') v`);
check('plafond : différé explicite', r.v.activated && r.v.deferred_days >= 19, JSON.stringify(r.v));
r = await one(`select ends_at <= now() + interval '400 days' + interval '1 minute' capped,
  ends_at + make_interval(days=>deferred_days) > now() + interval '419 days' eff
  from public.subscriptions where courier_id='${C1}'`);
check('ends_at plafonné, fin effective ~420j', r.capped && r.eff, JSON.stringify(r));
await db.exec(`update public.subscriptions
  set ends_at = now() + interval '500 days', deferred_days = 0
  where courier_id='${C1}'`);
await db.exec(`insert into public.saspay_sessions (session_id, courier_id, amount, currency, status)
  values ('sess-cap2','${C1}',2000,'XOF','pending')`);
r = await one(`select public.saspay_mark_session_paid('sess-cap2','REFCAP2',2000,'XOF') v`);
r = await one(`select ends_at > now() + interval '499 days' kept, deferred_days
  from public.subscriptions where courier_id='${C1}'`);
check('jamais raccourci (500j conservés + différé)', r.kept && r.deferred_days >= 29, JSON.stringify(r));
await db.exec(`update public.subscriptions
  set ends_at = now() + interval '10 days', deferred_days = 30
  where courier_id='${C1}'`);
await setUid(C1);
r = await one(`select public.get_my_subscription_state() v`);
check('état unique : différé converti, usable, jours restants',
  r.v.usable === true && r.v.deferred_days === 0 && r.v.days_remaining >= 39,
  JSON.stringify(r.v));

// ── Verrou checkout atomique ──
await setUid(null, 'service_role');
r = await one(`select public.saspay_claim_checkout('${C2}') v`);
check('claim checkout posé', r.v.claimed === true, JSON.stringify(r.v));
const lockId = r.v.lock_id;
r = await one(`select public.saspay_claim_checkout('${C2}') v`);
check('second claim refusé creating_in_progress',
  r.v.claimed === false && r.v.reason === 'creating_in_progress');
r = await one(`select public.saspay_release_checkout_claim('${lockId}') v`);
check('release claim', r.v === true);
await db.exec(`insert into public.saspay_sessions (session_id,courier_id,amount,currency,status)
  values ('sess-c2-pending','${C2}',2000,'XOF','pending')`);
r = await one(`select public.saspay_claim_checkout('${C2}') v`);
check('claim refusé si pending existe', r.v.reason === 'pending_exists');

// ── Refus admin non contournable ──
await setUid(ADMIN);
r = await one(`select public.admin_verify_courier('${C2}', false) v`);
check('admin refuse C2 (2 args, défaut)', r.v === 'ok', r.v);
await setUid(C2);
r = await one(`select public.submit_courier_dossier('5678-CD-02','abidjan','',
  'data:image/jpeg;base64,DDD2','data:image/jpeg;base64,EEE2',
  'data:image/jpeg;base64,FFF2') v`);
check('nouveau dossier après refus => admin_refused', r.v === 'admin_refused', r.v);
await setUid(null, 'service_role');
r = await one(`select public.ai_claim_verification('${C2}') v`);
check('IA bloquée après refus, nouveau dossier ou non',
  r.v.claimed === false && r.v.reason === 'admin_refused_admin_only', JSON.stringify(r.v));
// record direct avec faux claim : refus tient avant tout
r = await one(`select public.soutra_dossier_hash('${C2}') h`);
const hashC2 = r.h;
await db.exec(`insert into public.ai_verification_claims (courier_id, dossier_hash)
  values ('${C2}','${hashC2}')`);
r = await one(`select id from public.ai_verification_claims where courier_id='${C2}'`);
const claimId = r.id;
r = await one(`select public.ai_record_verification('${C2}','valide',99,'x','{}'::jsonb,'${claimId}','${hashC2}') v`);
check('record IA valide ne lève pas le refus', r.v === 'admin_refused', r.v);
r = await one(`select verified, verification_status from public.couriers where id='${C2}'`);
check('badge toujours retiré, statut refuse', r.verified === false && r.verification_status === 'refuse');
// empreinte vue : mauvaise => dossier_changed ; bonne => validation lève
await setUid(ADMIN);
r = await one(`select public.admin_verify_courier('${C2}', true, 'mauvaise-empreinte') v`);
check('admin valide un dossier non vu => dossier_changed', r.v === 'dossier_changed', r.v);
r = await one(`select public.get_courier_documents('${C2}') v`);
check('documents admin : verso + empreinte + refus',
  r.v.id_card_back_url?.includes('FFF2') && r.v.dossier_hash === hashC2 &&
  r.v.admin_refused_unlifted === true, JSON.stringify(r.v));
r = await one(`select public.admin_verify_courier('${C2}', true, '${hashC2}') v`);
check('admin valide le dossier vu => ok', r.v === 'ok', r.v);
r = await one(`select count(*)::int n from public.courier_refused_dossiers
  where courier_id='${C2}' and lifted_at is null`);
check('refus levé par admin uniquement', r.n === 0);

// ── Nom modifié après validation ──
await db.exec(`update public.subscriptions set status='actif',
  ends_at=now()+interval '20 days', frozen_since=null, deferred_days=0
  where courier_id='${C1}'`);
await setUid(C1);
await db.exec(`update public.profiles set name='KONAN Marc' where id='${C1}'`);
r = await one(`select verified from public.couriers where id='${C1}'`);
check('casse seule : badge conservé', r.verified === true);
await db.exec(`update public.profiles set name='Autre Personne' where id='${C1}'`);
r = await one(`select verified, online, verification_status from public.couriers where id='${C1}'`);
check('nom modifié après validation : badge retiré, revalidation',
  r.verified === false && r.online === false && r.verification_status === 'en_attente',
  JSON.stringify(r));
r = await one(`select frozen_since is not null frozen from public.subscriptions where courier_id='${C1}'`);
check('nom modifié : jours payés gelés', r.frozen === true);
await db.exec(`update public.profiles set name='Konan Marc' where id='${C1}'`);

// ── Helpers limités soi-même ──
await setUid(C1);
r = await one(`select public.courier_can_accept('${C2}') v`);
check('helper autre livreur => false', r.v === false);
r = await one(`select public.courier_dossier_complete('${C2}') v`);
check('dossier autre livreur => false', r.v === false);

// ── Dispatch : ouverture seulement après 3 vagues ──
await setUid(CLIENT);
const del = await one(`insert into public.deliveries
  (client_id, city, pickup_label, pickup_lat, pickup_lng, dropoff_label,
   dropoff_lat, dropoff_lng, parcel_description, price, recipient_name,
   recipient_phone, confirmation_code)
  values ('${CLIENT}','daloa','A',6.87,-6.45,'B',6.90,-6.40,'colis',1500,
          'Dest','0707070707','000000')
  returning id, city, confirmation_code`);
check('ville demande canonique', del.city === 'Daloa', del.city);
check('code serveur 6 chiffres', /^[0-9]{6}$/.test(del.confirmation_code), del.confirmation_code);
// Rang 16 : une vague VIDE n'est plus brûlée par les polls (avant, 3
// dispatchs en 15 s ouvraient la demande). Vague 1 réessayée, ouverture
// seulement après 120 s en attente sans offre possible.
for (let i = 1; i <= 3; i++) {
  await db.exec(`select public.dispatch_pending_deliveries()`);
  await db.exec(`update public.soutra_function_throttle
    set last_run_at = now() - interval '10 seconds'`);
}
r = await one(`select dispatch_wave, dispatch_open from public.deliveries where id='${del.id}'`);
check('vagues vides non brûlées : vague 1, pas ouvert',
  r.dispatch_open === false && r.dispatch_wave === 1, JSON.stringify(r));
await db.exec(`update public.deliveries
  set pending_since = now() - interval '121 seconds' where id='${del.id}'`);
await db.exec(`select public.dispatch_pending_deliveries()`);
r = await one(`select dispatch_wave, dispatch_open from public.deliveries where id='${del.id}'`);
check('ouverture après 120 s sans offre possible',
  r.dispatch_open === true, JSON.stringify(r));

// ── Annulation client : offres accepted remplacées ──
await db.exec(`insert into public.delivery_offers
  (delivery_id, courier_id, wave, status, expires_at)
  values ('${del.id}','${C2}',1,'accepted',now()+interval '30 seconds')`);
r = await one(`select public.client_cancel_delivery('${del.id}') v`);
check('annulation client ok', r.v === 'ok', r.v);
r = await one(`select status from public.delivery_offers where delivery_id='${del.id}'`);
check('offre accepted superseded', r.status === 'superseded', r.status);

// ── GPS : saut impossible et fix périmé ignorés ──
await db.exec(`insert into public.courier_positions (courier_id, lat, lng, updated_at)
  values ('${C1}', 5.35, -4.01, now())`);
await db.exec(`update public.courier_positions
  set lat=9.45, lng=-5.63, updated_at=now() where courier_id='${C1}'`);
r = await one(`select lat from public.courier_positions where courier_id='${C1}'`);
check('saut GPS impossible ignoré', Math.abs(r.lat - 5.35) < 0.01, String(r.lat));
await db.exec(`update public.courier_positions
  set lat=5.36, lng=-4.02, updated_at=now()-interval '10 minutes'
  where courier_id='${C1}'`);
r = await one(`select lat from public.courier_positions where courier_id='${C1}'`);
check('fix périmé ignoré', Math.abs(r.lat - 5.35) < 0.01, String(r.lat));

// ── Promo : min 8, retours mappés ──
let promoErr = '';
try {
  await db.exec(`insert into public.promo_codes (code, days, max_uses, expires_at, active)
    values ('COURT', 7, 10, now()+interval '30 days', true)`);
} catch (e) { promoErr = e.message; }
check('promo < 8 caractères refusée à la création', /8 caractères/.test(promoErr), promoErr);
await db.exec(`insert into public.promo_codes (code, days, max_uses, expires_at, active)
  values ('BIENVENUE2026', 7, 10, now()+interval '30 days', true)`);
await setUid(C2);
r = await one(`select public.redeem_promo_code('bienvenue2026') v`);
check('promo valide ok', r.v === 'ok', r.v);
r = await one(`select public.redeem_promo_code('BIENVENUE2026') v`);
check('promo déjà utilisée mappée', r.v === 'already_used', r.v);
r = await one(`select public.redeem_promo_code('INEXISTANT1') v`);
check('promo inconnue invalid générique', r.v === 'invalid', r.v);

// ── Rate-limit inscription durable ──
await setUid(null, 'service_role');
let allowed = 0;
for (let i = 0; i < 7; i++) {
  r = await one(`select public.register_rate_limit_hit('1.2.3.4','0707070707') v`);
  if (r.v.allowed) allowed++;
}
check('rate-limit téléphone 5/h durable', allowed === 5, String(allowed));
r = await one(`select public.register_rate_limit_hit('1.2.3.4','0707070707') v`);
check('rate-limit raison phone', r.v.reason === 'phone');

// ── Signatures ──
r = await one(`select to_regprocedure('public.ai_record_verification(uuid,text,integer,text,jsonb)') is null gone,
  to_regprocedure('public.get_my_subscription_state()') is not null state_rpc`);
check('ai_record 5 args supprimée, état abonnement présent', r.gone && r.state_rpc);

// ── Rang 15 : sondes en rôle authenticated RÉEL (SET ROLE) ──
// Les scénarios ci-dessus tournent en propriétaire avec JWT simulé ;
// ici current_user vaut vraiment 'authenticated', comme PostgREST /
// pg_graphql en production. C'est ce qui prouve C1 et C2.
const P_CLIENT = '55555555-5555-5555-5555-555555555555';
const P_COURIER = '66666666-6666-6666-6666-666666666666';
const P_NEW = '77777777-7777-7777-7777-777777777777';
await setUid(null, '');
await db.exec(`
  insert into auth.users values ('${P_CLIENT}','pc@x.ci'),
    ('${P_COURIER}','pl@x.ci'),('${P_NEW}','pn@x.ci');
  insert into public.profiles (id, phone, name, role, is_admin) values
    ('${P_CLIENT}','+2250700000011','Client Sonde','client',false),
    ('${P_COURIER}','+2250700000012','Livreur Sonde','courier',false),
    ('${P_NEW}','+2250700000013','Nouveau Sonde','courier',false);
  insert into public.couriers
    (id, plate, city, zone, photo_url, id_card_url, id_card_back_url,
     verified, verification_status)
  values ('${P_COURIER}','9999 ZZ 09','Abidjan','',
     'data:image/jpeg;base64,GGG','data:image/jpeg;base64,HHH',
     'data:image/jpeg;base64,III',true,'valide_admin');
  insert into public.subscriptions (courier_id, amount, status, ends_at)
  values ('${P_COURIER}',2000,'actif',now()+interval '30 days');
  -- couriers_insert_guard force verified=false à l'insertion, même en
  -- propriétaire : valider après coup, comme le ferait l'admin/IA.
  update public.couriers
     set verified = true, verification_status = 'valide_admin'
   where id = '${P_COURIER}';
`);
const asRole = async (uid, role = 'authenticated') => {
  await setUid(uid, role);
  await db.exec(`set role ${role}`);
};
const asOwner = async () => { await db.exec(`reset role`); await setUid(null, ''); };

// C2 : insert delivery direct par le client (trigger ville canonique
// → strip_accents). Avant rang 15 : permission denied.
await asRole(P_CLIENT);
let probeDel = null, probeErr = '';
try {
  probeDel = await one(`insert into public.deliveries
    (client_id, city, pickup_label, pickup_lat, pickup_lng, dropoff_label,
     dropoff_lat, dropoff_lng, parcel_description, price, recipient_name,
     recipient_phone)
    values ('${P_CLIENT}','bouaké','A',7.69,-5.03,'B',7.72,-5.00,'colis',
            1200,'Dest','0707070707')
    returning id, city, price, status`);
} catch (e) { probeErr = e.message; }
check('C2 insert delivery direct authenticated OK',
  !!probeDel && probeDel.city === 'Bouaké' && probeDel.price === 1200,
  probeErr || JSON.stringify(probeDel));
// C2 bis : insert couriers direct (couriers_insert_guard → canonical).
await asRole(P_NEW);
probeErr = '';
try {
  await db.exec(`insert into public.couriers (id, plate, city, verified)
    values ('${P_NEW}','1111 AA 01','san pédro',true)`);
} catch (e) { probeErr = e.message; }
await asOwner();
r = await one(`select city, verified from public.couriers where id='${P_NEW}'`);
check('C2 insert couriers direct OK, ville canonique, verified forcé false',
  !probeErr && r.city === 'San-Pédro' && r.verified === false,
  probeErr || JSON.stringify(r));

// Parcours livreur réel en authenticated : en ligne + heartbeat, puis
// dispatch déclenché par le client (non-admin) : les variantes
// internes doivent offrir la course au livreur éligible.
await asRole(P_COURIER);
r = await one(`select public.courier_set_online(true) v`);
check('set_online authenticated ok (wrappers soi-même)', r.v === 'ok', r.v);
r = await one(`select public.courier_heartbeat() is not null v`);
check('heartbeat authenticated ok', r.v === true);
await asRole(P_CLIENT);
// La course sonde est à Bouaké, le livreur à Abidjan : course Abidjan.
const delAbj = await one(`insert into public.deliveries
  (client_id, city, pickup_label, pickup_lat, pickup_lng, dropoff_label,
   dropoff_lat, dropoff_lng, parcel_description, price, recipient_name,
   recipient_phone)
  values ('${P_CLIENT}','abidjan','A',5.35,-4.01,'B',5.38,-3.98,'colis',
          1200,'Dest','0707070707')
  returning id, city`);
await asOwner();
await db.exec(`update public.soutra_function_throttle
  set last_run_at = now() - interval '10 seconds'`);
await asRole(P_CLIENT);
await db.exec(`select public.dispatch_pending_deliveries()`);
await asOwner();
r = await one(`select count(*)::int n from public.delivery_offers
  where delivery_id='${delAbj.id}' and courier_id='${P_COURIER}'
    and status='offered'`);
check('dispatch par client non-admin offre au livreur éligible (interne)',
  r.n === 1, JSON.stringify(r));
const codeBefore = (await one(
  `select confirmation_code c from public.deliveries where id='${delAbj.id}'`)).c;
await asRole(P_COURIER);
r = await one(`select public.accept_delivery('${delAbj.id}') v`);
check('accept_delivery authenticated ok', r.v === 'ok', r.v);

// C1 : même transaction, heartbeat (pose soutra.trusted=true) PUIS
// écritures directes interdites. Le GUC est bien posé, mais
// soutra_is_trusted doit rester false et les triggers s'appliquer.
await db.exec(`
  begin;
  select public.courier_heartbeat();
  create temp table probe_flags on commit drop as
    select current_setting('soutra.trusted', true) as guc,
           public.soutra_is_trusted() as trusted,
           current_user::text as cu,
           public.courier_can_accept('${C1}') as can_accept_other,
           public.courier_dossier_complete('${C1}') as dossier_other,
           public.soutra_has_unlifted_refusal('${C1}') as refusal_other,
           public.courier_can_take_delivery('${C1}', '${delAbj.id}')
             as can_take_other;
  update public.profiles set is_admin = true, role = 'admin'
   where id = '${P_COURIER}';
  update public.deliveries
     set price = 1, confirmation_code = '123456'
   where id = '${delAbj.id}';
  update public.couriers set rating_avg = 5, rating_count = 999
   where id = '${P_COURIER}';
  commit;
`).catch(async (e) => { await db.exec('rollback').catch(() => {}); throw e; });
// probe_flags était on commit drop : relire les effets en propriétaire.
await asOwner();
r = await one(`select is_admin, role::text role from public.profiles
  where id='${P_COURIER}'`);
check('C1 heartbeat + update is_admin même tx REFUSÉ',
  r.is_admin === false && r.role === 'courier', JSON.stringify(r));
r = await one(`select price, confirmation_code, status::text status
  from public.deliveries where id='${delAbj.id}'`);
check('C1 heartbeat + update prix/code même tx REFUSÉS',
  r.price === 1200 && r.confirmation_code === codeBefore &&
  r.status === 'acceptee', JSON.stringify(r));
r = await one(`select rating_avg, rating_count from public.couriers
  where id='${P_COURIER}'`);
check('C1 heartbeat + update rating même tx REFUSÉ',
  Number(r.rating_avg) === 0 && r.rating_count === 0, JSON.stringify(r));
// Refaire la sonde drapeaux en gardant la table temporaire le temps de lire.
await asRole(P_COURIER);
await db.exec(`
  begin;
  select public.courier_heartbeat();
  create temp table probe_flags2 as
    select current_setting('soutra.trusted', true) as guc,
           public.soutra_is_trusted() as trusted,
           current_user::text as cu,
           public.courier_can_accept('${C1}') as can_accept_other,
           public.courier_dossier_complete('${C1}') as dossier_other,
           public.soutra_has_unlifted_refusal('${C1}') as refusal_other,
           public.courier_can_take_delivery('${C1}', '${delAbj.id}')
             as can_take_other;
  commit;
`);
r = await one(`select * from probe_flags2`);
check('C1 GUC posé par heartbeat mais is_trusted=false en authenticated',
  r.guc === 'true' && r.trusted === false && r.cu === 'authenticated',
  JSON.stringify(r));
check('helpers d\'autrui fermés même après heartbeat (même tx)',
  r.can_accept_other === false && r.dossier_other === false &&
  r.refusal_other === false && r.can_take_other === 'not_eligible',
  JSON.stringify(r));
await db.exec(`drop table probe_flags2`);
// Variantes internes inatteignables en authenticated.
let internalErr = '';
try {
  await db.exec(`select public.soutra_courier_can_accept_internal('${C1}')`);
} catch (e) { internalErr = e.message; }
check('variante interne can_accept refusée à authenticated',
  /permission denied/i.test(internalErr), internalErr);
internalErr = '';
try {
  await db.exec(
    `select public.soutra_courier_can_take_delivery_internal('${C1}','${delAbj.id}')`);
} catch (e) { internalErr = e.message; }
check('variante interne can_take refusée à authenticated',
  /permission denied/i.test(internalErr), internalErr);
// GUC posé à la main (client SQL) : ne donne toujours rien.
await db.exec(`
  begin;
  select set_config('soutra.trusted', 'true', true);
  update public.profiles set is_admin = true where id = '${P_COURIER}';
  commit;
`);
await asOwner();
r = await one(`select is_admin from public.profiles where id='${P_COURIER}'`);
check('C1 GUC posé à la main : is_admin toujours refusé', r.is_admin === false);
// Abonnement : écriture directe refusée (privilèges) même après heartbeat.
await asRole(P_COURIER);
let subErr = '';
try {
  await db.exec(`
    begin;
    select public.courier_heartbeat();
    update public.subscriptions set ends_at = now() + interval '10 years'
     where courier_id = '${P_COURIER}';
    commit;
  `);
} catch (e) { subErr = e.message; await db.exec('rollback').catch(() => {}); }
check('update abonnement direct refusé après heartbeat',
  /permission denied/i.test(subErr), subErr);
await asOwner();
r = await one(`select ends_at < now() + interval '31 days' ok
  from public.subscriptions where courier_id='${P_COURIER}'`);
check('ends_at abonnement inchangé', r.ok === true);

// Admin et service_role restent de confiance en écriture directe.
await asRole(ADMIN);
r = await one(`select public.soutra_is_trusted() v`);
check('admin authenticated : is_trusted=true', r.v === true);
await db.exec(`update public.couriers set rating_avg = 4.5
  where id = '${P_COURIER}'`);
await asOwner();
r = await one(`select rating_avg from public.couriers where id='${P_COURIER}'`);
check('admin écriture directe appliquée (rating)', Number(r.rating_avg) === 4.5,
  JSON.stringify(r));
await db.exec(`update public.couriers set rating_avg = 0 where id='${P_COURIER}'`);
await asRole(null, 'service_role');
r = await one(`select public.soutra_is_trusted() v`);
check('service_role : is_trusted=true', r.v === true);
await db.exec(`update public.couriers set rating_avg = 3.5
  where id = '${P_COURIER}'`);
await asOwner();
r = await one(`select rating_avg from public.couriers where id='${P_COURIER}'`);
check('service_role écriture directe appliquée (rating)',
  Number(r.rating_avg) === 3.5, JSON.stringify(r));
await db.exec(`update public.couriers set rating_avg = 0 where id='${P_COURIER}'`);

// pg_graphql simulé : fermé aux rôles API par le rang 15 §5.
r = await one(`select
  has_function_privilege('authenticated','graphql.resolve()','execute') a,
  has_function_privilege('anon','graphql_public.graphql()','execute') b,
  has_schema_privilege('authenticated','graphql','usage') c,
  has_function_privilege('authenticated',
    'public.soutra_strip_accents(text)','execute') strip_auth,
  has_function_privilege('anon',
    'public.soutra_strip_accents(text)','execute') strip_anon`);
check('pg_graphql fermé à anon/authenticated, strip_accents auth seul',
  r.a === false && r.b === false && r.c === false &&
  r.strip_auth === true && r.strip_anon === false, JSON.stringify(r));
// Rang 14 réappliqué après rang 15 : garde d'ordre, refus explicite.
let orderErr = '';
try { await db.exec(readFileSync(ROOT + CHAIN[13], 'utf8')); }
catch (e) { orderErr = e.message; }
check('réapplication rang 14 après rang 15 refusée',
  /déjà dépassée/.test(orderErr), orderErr.slice(0, 160));
r = await one(`select max(rank) m from public.schema_migrations`);
check('registre au rang 17', r.m === 17, JSON.stringify(r));

// ─── Sondes rang 16 (audit post-GPS) ───────────────────────────────────────
// Avancement avec preuve : delAbj est acceptee par P_COURIER, sans GPS.
await asRole(P_COURIER);
r = await one(`select public.advance_delivery('${delAbj.id}') v`);
check('advance sans preuve refusé', r.v === 'pickup_proof_required', r.v);
await asRole(P_CLIENT);
r = await one(`select public.client_confirm_delivery('${delAbj.id}') v`);
check('client_confirm dès acceptee refusé', r.v === false);
r = await one(`select public.client_confirm_pickup('${delAbj.id}') v`);
check('client_confirm_pickup ok', r.v === 'ok', r.v);
await asRole(P_COURIER);
r = await one(`select public.advance_delivery('${delAbj.id}') v`);
check('advance avec confirmation client ok', r.v === 'ok', r.v);
await asRole(P_CLIENT);
r = await one(`select public.client_confirm_delivery('${delAbj.id}') v`);
check('client_confirm dès recuperee refusé', r.v === false);
await asRole(P_COURIER);
r = await one(`select public.advance_delivery('${delAbj.id}') v`);
check('advance recuperee→en_route ok', r.v === 'ok', r.v);
await asRole(P_CLIENT);
r = await one(`select public.client_confirm_delivery('${delAbj.id}') v`);
check('client_confirm en_route ok', r.v === true);
await asOwner();

// Création encadrée : prix plafond + ville/points incohérents refusés.
let capErr = '';
try {
  await db.exec(`insert into public.deliveries
    (client_id, city, pickup_label, pickup_lat, pickup_lng, dropoff_label,
     dropoff_lat, dropoff_lng, parcel_description, price, recipient_name,
     recipient_phone)
    values ('${P_CLIENT}','abidjan','A',5.35,-4.01,'B',5.38,-3.98,'colis',
            500000,'Dest','0707070707')`);
} catch (e) { capErr = e.message; }
check('prix au-dessus du plafond plausible refusé', /maximum/.test(capErr), capErr);
let cityErr = '';
try {
  await db.exec(`insert into public.deliveries
    (client_id, city, pickup_label, pickup_lat, pickup_lng, dropoff_label,
     dropoff_lat, dropoff_lng, parcel_description, price, recipient_name,
     recipient_phone)
    values ('${P_CLIENT}','bouaké','A',5.35,-4.01,'B',5.38,-3.98,'colis',
            1200,'Dest','0707070707')`);
} catch (e) { cityErr = e.message; }
check('points hors ville choisie refusés', /hors de la ville/.test(cityErr), cityErr);

// Requeue : annulation livreur → ré-offre, annulant exclu définitivement.
await asRole(P_COURIER);
await db.exec(`select public.courier_set_online(true)`);
await db.exec(`select public.courier_heartbeat()`);
await asRole(P_CLIENT);
const delRequeue = await one(`insert into public.deliveries
  (client_id, city, pickup_label, pickup_lat, pickup_lng, dropoff_label,
   dropoff_lat, dropoff_lng, parcel_description, price, recipient_name,
   recipient_phone)
  values ('${P_CLIENT}','abidjan','A',5.35,-4.01,'B',5.38,-3.98,'colis',
          1200,'Dest','0707070707') returning id`);
await asOwner();
await db.exec(`select public.soutra_dispatch_pending_deliveries()`);
await asRole(P_COURIER);
r = await one(`select public.accept_delivery('${delRequeue.id}') v`);
check('requeue: acceptation initiale ok', r.v === 'ok', r.v);
r = await one(`select public.courier_cancel_delivery('${delRequeue.id}') v`);
check('requeue: annulation livreur ok', r.v === 'ok', r.v);
r = await one(`select public.accept_delivery('${delRequeue.id}') v`);
check('requeue: même livreur exclu (previously_cancelled)',
  r.v === 'previously_cancelled', r.v);
await asOwner();
r = await one(`select status, dispatch_open from public.deliveries
  where id='${delRequeue.id}'`);
check('requeue: demande repartie en attente', r.status === 'en_attente',
  JSON.stringify(r));

// Code : déverrouillage admin au-delà de la limite client.
await db.exec(`update public.deliveries set code_attempts = 5, code_unlocks = 3
  where id='${delRequeue.id}'`);
await asRole(ADMIN);
r = await one(`select public.admin_unlock_confirmation_code(
  '${delRequeue.id}', 'client joint par téléphone') v`);
check('admin unlock code ok', r.v === 'ok', r.v);
await asOwner();
r = await one(`select code_attempts from public.deliveries
  where id='${delRequeue.id}'`);
check('admin unlock: essais remis à zéro', r.code_attempts === 0);

// Promo illimitée bornée par expiration.
await db.exec(`insert into public.promo_codes
  (code, days, max_uses, expires_at, active)
  values ('ILLIMITE16', 30, null, now() + interval '30 days', true)`);
r = await one(`select max_uses from public.promo_codes
  where code='ILLIMITE16'`);
check('promo illimitée (max_uses null) acceptée', r.max_uses === null);
let promoErr16 = '';
try {
  await db.exec(`insert into public.promo_codes
    (code, days, max_uses, expires_at, active)
    values ('SANSFIN16', 30, null, null, true)`);
} catch (e) { promoErr16 = e.message; }
check('promo sans expiration refusée', /expiration/.test(promoErr16), promoErr16);

// Annuaire fermé : un client ne liste plus les livreurs vérifiés.
await asRole(P_CLIENT);
r = await one(`select count(*)::int n from public.couriers
  where id='${C1}'`);
check('annuaire: livreur non vis-à-vis invisible', r.n === 0, JSON.stringify(r));
await asOwner();

// Register CGNAT : 40 inscriptions même IP, numéros distincts, autorisées.
r = await one(`select (
  select bool_and((public.register_rate_limit_hit(
    '41.202.1.1', '0700000' || lpad(g::text, 3, '0'))->>'allowed')::boolean)
  from generate_series(1, 40) g) v`);
check('register CGNAT: IP partagée non bloquante à 40/h', r.v === true);

// Remboursement atomique idempotent : un seul retrait de jours.
const REFUND_COURIER = '88888888-8888-8888-8888-888888888888';
await db.exec(`
  insert into auth.users values ('${REFUND_COURIER}','r@x.ci')
  on conflict do nothing;
  insert into public.profiles (id, phone, name, role, is_admin)
  values ('${REFUND_COURIER}','+2250700000016','Livreur Remboursé','courier',false)
  on conflict do nothing;
  insert into public.couriers (id, plate, city, zone, verified)
  values ('${REFUND_COURIER}','8888 YY 08','Abidjan','',true)
  on conflict do nothing;
  update public.couriers set verified = true where id='${REFUND_COURIER}';
  insert into public.subscriptions (courier_id, amount, status, ends_at)
  values ('${REFUND_COURIER}',2000,'actif',now()+interval '30 days');`);
r = await one(`select public.saspay_apply_refund(
  'REF-R16', null, '${REFUND_COURIER}', 30) v`);
check('remboursement appliqué une fois', r.v.applied === true, JSON.stringify(r.v));
r = await one(`select public.saspay_apply_refund(
  'REF-R16', null, '${REFUND_COURIER}', 30) v`);
check('remboursement rejoué = doublon, pas de second retrait',
  r.v.duplicate === true, JSON.stringify(r.v));

// Journal webhook : outcome final remplace l'initial.
await db.exec(`select public.saspay_journal_event(
  'transaction.success', 'tx16', 'REF-J16', null, null, 2000, 'XOF',
  null, 'unmatched', '{}'::jsonb)`);
await db.exec(`select public.saspay_journal_event(
  'transaction.success', 'tx16', 'REF-J16', null, null, 2000, 'XOF',
  null, 'processed', '{}'::jsonb)`);
r = await one(`select outcome from public.saspay_events
  where transaction_reference='REF-J16'`);
check('journal: outcome final processed', r.outcome === 'processed', r.outcome);

// ─── Sondes rang 17 : commande exacte app + écritures directes ─────────────
// Régression du 15 déc. 2026 00h03 : demande 21,1 km / 2 550 F /
// Standard refusée « serveur en cours de mise à jour »
// (42883 gen_random_bytes hors search_path, pgcrypto dans extensions).
// Ici pgcrypto EST dans extensions (bootstrap) : sans le rang 17,
// l'insert ci-dessous échoue exactement comme en production.
r = await one(`select extnamespace::regnamespace::text ns from pg_extension
  where extname = 'pgcrypto'`);
check('pgcrypto dans extensions (fidélité Supabase)', r.ns === 'extensions', r.ns);
r = await one(`select count(*)::int n from pg_proc
  where pronamespace = 'public'::regnamespace
    and prosrc like '%gen_random_bytes(%'`);
check('aucune fonction public n\'appelle gen_random_bytes', r.n === 0, JSON.stringify(r));

await asRole(P_CLIENT);
let exactDel = null, exactErr = '';
try {
  exactDel = await one(`insert into public.deliveries
    (id, client_id, courier_id, city, pickup_label, pickup_lat, pickup_lng,
     dropoff_label, dropoff_lat, dropoff_lng, parcel_description, price,
     speed, recipient_name, recipient_phone, confirmation_code, status,
     pending_since, idempotency_key)
    values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa','${P_CLIENT}',null,
     'Abidjan','Plateau, Abidjan',5.3599,-4.0083,'Anyama, Abidjan',
     5.5499,-4.0083,'Colis test',2550,'standard','Destinataire Test',
     '0707070707','123456','en_attente',now(),'probe-rang17')
    returning id, created_at`);
} catch (e) { exactErr = e.message; }
check('rang17 insert commande EXACT app (21,1 km, 2550 F, standard)',
  !!exactDel?.id && !!exactDel?.created_at, exactErr);
await asOwner();
r = await one(`select price, speed, status::text status,
    confirmation_code, tracking_token
  from public.deliveries where id='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'`);
check('rang17 prix/vitesse/statut stockés, code 6 chiffres, jeton 32 hex',
  r.price === 2550 && r.speed === 'standard' && r.status === 'en_attente' &&
  /^[0-9]{6}$/.test(r.confirmation_code) &&
  /^[0-9a-f]{32}$/.test(r.tracking_token), JSON.stringify(r));

// Toutes les autres écritures directes de l'app (src/store.tsx), en
// rôle authenticated réel, avec leurs colonnes exactes.
const directWrite = async (label, uid, sql) => {
  await asRole(uid);
  let err = '', rows = null;
  try { rows = await q(sql); } catch (e) { err = e.message; }
  check(label, !err && (rows?.length ?? 0) >= 1, err || JSON.stringify(rows));
  return rows?.[0];
};
await directWrite('direct profiles update recovery_email', P_CLIENT,
  `update public.profiles set recovery_email='client@x.ci'
    where id='${P_CLIENT}' returning id`);
await directWrite('direct profiles update name', P_CLIENT,
  `update public.profiles set name='Client Sonde' where id='${P_CLIENT}'
    returning id`);
const addr17 = await directWrite('direct saved_addresses insert', P_CLIENT,
  `insert into public.saved_addresses (client_id, label, address_text, lat, lng)
   values ('${P_CLIENT}','Maison','Cocody [Abidjan]',5.36,-4.01) returning id`);
await directWrite('direct saved_addresses update', P_CLIENT,
  `update public.saved_addresses set label='Bureau',
     address_text='Plateau [Abidjan]', lat=5.32, lng=-4.02
    where id='${addr17.id}' returning id`);
await directWrite('direct saved_addresses delete', P_CLIENT,
  `delete from public.saved_addresses where id='${addr17.id}' returning id`);
const sup17 = await directWrite('direct support_reports insert', P_CLIENT,
  `insert into public.support_reports (reporter_id, delivery_id, category, message)
   values ('${P_CLIENT}',null,'autre','Message de test support') returning id`);
const biz17 = await directWrite('direct business_requests insert', P_CLIENT,
  `insert into public.business_requests
     (profile_id, company_name, phone, estimated_volume, message)
   values ('${P_CLIENT}','Entreprise Test','0707070707','10 par jour','Demande test')
   returning id`);
// Course livrée préparée en propriétaire pour la notation client.
await asOwner();
await db.exec(`
  insert into public.deliveries
    (id, client_id, city, pickup_label, pickup_lat, pickup_lng, dropoff_label,
     dropoff_lat, dropoff_lng, parcel_description, price, recipient_name,
     recipient_phone)
  values ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb','${P_CLIENT}','Abidjan','A',
          5.35,-4.01,'B',5.38,-3.98,'colis',1200,'Dest','0707070707');
  update public.deliveries set courier_id='${P_COURIER}', status='livree',
    delivered_at=now() where id='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';`);
await directWrite('direct ratings insert', P_CLIENT,
  `insert into public.ratings (delivery_id, courier_id, client_id, stars, comment)
   values ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb','${P_COURIER}',
           '${P_CLIENT}',5,'Très bien') returning id`);
await directWrite('direct courier_positions upsert (insert)', P_COURIER,
  `insert into public.courier_positions (courier_id, lat, lng, updated_at)
   values ('${P_COURIER}',5.36,-4.01,now())
   on conflict (courier_id) do update set lat=excluded.lat,
     lng=excluded.lng, updated_at=excluded.updated_at returning courier_id`);
await directWrite('direct courier_positions upsert (conflit)', P_COURIER,
  `insert into public.courier_positions (courier_id, lat, lng, updated_at)
   values ('${P_COURIER}',5.37,-4.02,now())
   on conflict (courier_id) do update set lat=excluded.lat,
     lng=excluded.lng, updated_at=excluded.updated_at returning courier_id`);
await directWrite('direct couriers update dossier', P_COURIER,
  `update public.couriers set plate='9999 ZZ 09', city='Abidjan', zone='',
     photo_url='data:image/jpeg;base64,GGG',
     id_card_url='data:image/jpeg;base64,HHH',
     id_card_back_url='data:image/jpeg;base64,III'
    where id='${P_COURIER}' returning id`);
// Course acceptée par le livreur sonde pour code_help / preuve photo.
await asOwner();
await db.exec(`
  insert into public.deliveries
    (id, client_id, city, pickup_label, pickup_lat, pickup_lng, dropoff_label,
     dropoff_lat, dropoff_lng, parcel_description, price, recipient_name,
     recipient_phone)
  values ('cccccccc-cccc-cccc-cccc-cccccccccccc','${P_CLIENT}','Abidjan','A',
          5.35,-4.01,'B',5.38,-3.98,'colis',1200,'Dest','0707070707');
  update public.deliveries set courier_id='${P_COURIER}', status='acceptee',
    accepted_at=now() where id='cccccccc-cccc-cccc-cccc-cccccccccccc';`);
await directWrite('direct deliveries update code_help_requested_at', P_COURIER,
  `update public.deliveries set code_help_requested_at=now()
    where id='cccccccc-cccc-cccc-cccc-cccccccccccc' returning id`);
await directWrite('direct deliveries update delivery_proof_url', P_COURIER,
  `update public.deliveries
      set delivery_proof_url='data:image/jpeg;base64,ZZZ'
    where id='cccccccc-cccc-cccc-cccc-cccccccccccc' returning id`);
const P_NEW2 = '99999999-9999-9999-9999-999999999999';
await asOwner();
await db.exec(`
  insert into auth.users values ('${P_NEW2}','pn2@x.ci');
  insert into public.profiles (id, phone, name, role, is_admin)
  values ('${P_NEW2}','+2250700000019','Nouveau Sonde 2','courier',false);`);
await directWrite('direct couriers insert fallback dossier', P_NEW2,
  `insert into public.couriers
     (id, plate, city, zone, photo_url, id_card_url, id_card_back_url,
      referral_code)
   values ('${P_NEW2}','8888 YY 08','Abidjan','Yopougon',
     'data:image/jpeg;base64,AAA','data:image/jpeg;base64,BBB',
     'data:image/jpeg;base64,CCC','SOUTRA-TEST1717') returning id`);
await directWrite('direct support_reports update status admin', ADMIN,
  `update public.support_reports set status='en_cours'
    where id='${sup17.id}' returning id`);
await directWrite('direct business_requests update status admin', ADMIN,
  `update public.business_requests set status='en_cours'
    where id='${biz17.id}' returning id`);
const promo17 = await directWrite('direct promo_codes insert admin', ADMIN,
  `insert into public.promo_codes (code, days, max_uses, expires_at, created_by)
   values ('RANG17TEST',7,10,now()+interval '30 days','${ADMIN}') returning id`);
await directWrite('direct promo_codes update active admin', ADMIN,
  `update public.promo_codes set active=false where id='${promo17.id}'
    returning id`);
await asOwner();

console.log(`\n${pass} ok, ${fail} échecs`);
await db.close();
process.exit(fail ? 1 : 0);
