// SOUTRAMOTOR — Simulation de la chaîne SQL complète (1 -> 14) sur
// PostgreSQL embarqué (PGlite), avec scénarios comportementaux de
// l'audit final : preuve SasPay exacte, sessions terminales, crédit
// différé, refus admin non contournable, nom modifié, dispatch par
// vagues, GPS, promo, rate-limit durable.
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
];
const db = new PGlite({ extensions: { pgcrypto } });
await db.exec(`
  create role anon; create role authenticated; create role service_role;
  create role supabase_admin;
  create schema auth;
  create table auth.users (id uuid primary key, email text);
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
  create function auth.role() returns text language sql stable as
    $$ select nullif(current_setting('test.role', true), '') $$;
  grant usage on schema public to anon, authenticated, service_role;
  create publication supabase_realtime;
`);
for (const name of CHAIN) await db.exec(readFileSync(ROOT + name, 'utf8'));
// réapplication rang 14 (idempotence)
await db.exec(readFileSync(ROOT + CHAIN[13], 'utf8'));
console.log('OK chaîne 1-14 + réapplication 14');
// Le drapeau trusted posé en session par les migrations ne doit pas
// fuiter dans les scénarios (en prod, chaque requête PostgREST est neuve).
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
for (let i = 1; i <= 3; i++) {
  await db.exec(`select public.dispatch_pending_deliveries()`);
  // contourner le throttle 2s entre appels simulés
  await db.exec(`update public.soutra_function_throttle
    set last_run_at = now() - interval '10 seconds'`);
  r = await one(`select dispatch_wave, dispatch_open from public.deliveries where id='${del.id}'`);
  if (i < 3) check(`vague ${i} sans livreur : pas encore ouvert`,
    r.dispatch_open === false && r.dispatch_wave === i, JSON.stringify(r));
  else check('après 3 vagues : ouvert', r.dispatch_open === true, JSON.stringify(r));
}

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

console.log(`\n${pass} ok, ${fail} échecs`);
await db.close();
process.exit(fail ? 1 : 0);
