// SOUTRAMOTOR — Test de contrat statique app ↔ SQL (audit complet n°2,
// 14 déc. 2026 : les défauts critiques C1–C3/C5 vivaient dans les contrats
// entre src/, supabase/*.sql et les Edge Functions, qu'aucun test ne couvrait).
//
// Lancer :  node scripts/test-contrat-app-sql.mjs
// Sortie :  liste claire des incohérences, exit 1 si au moins une ; exit 0
//           seulement si tout le contrat tient. Aucune dépendance, aucune
//           connexion réseau/base : lecture statique des fichiers du dépôt.
//
// Ce qui est vérifié :
//   1. RPC : chaque appel .rpc('nom', {args}) de src/ (y compris les helpers
//      rpc()/rpcTry() d'AdminHome) correspond à une fonction définie dans la
//      chaîne canonique supabase/*.sql, avec des noms d'arguments compatibles
//      (aucun argument inconnu, aucun paramètre requis manquant). En cas de
//      redéfinition, c'est la DERNIÈRE définition dans l'ordre canonique qui
//      fait foi (même nom + mêmes types = remplacement, comme PostgreSQL).
//      rpcTry('nom', [{...}, {...}]) est accepté si AU MOINS une variante
//      correspond exactement (l'app essaie les variantes jusqu'à succès).
//   2. Statuts de livraison utilisés dans src/ (type DeliveryStatus,
//      STATUS_LABELS, ACTIVE_STATUSES) présents dans l'enum SQL
//      delivery_status (CREATE TYPE ou ALTER TYPE ... ADD VALUE).
//   3. Colonnes sélectionnées explicitement (.select('...') et constantes
//      *_COLS) existantes dans le schéma/migrations (CREATE TABLE /
//      ADD COLUMN), sur la bonne table quand elle est identifiable.
//      select('*') est refusé (colonnes sensibles).
//   4. Absence dans src/ de « Lancer/Relancer la vérification » (validation
//      IA automatique, sans bouton), de « Valider +30 » (aucune validation
//      manuelle d'abonnement) et du code de confirmation à 4 chiffres
//      (le serveur exige 6 chiffres) : texte affiché, génération
//      newConfirmationCode, saisie tronquée à 4.
//   5. Modèle Gemini par défaut dans supabase/functions/ =
//      gemini-3.5-flash-lite (le défaut gemini-2.5-flash est fermé aux
//      nouveaux projets ; tout autre modèle dans le code échoue).
//   6. Chaîne de migrations : chaque supabase/*.sql est dans l'ordre
//      canonique ci-dessous (ou explicitement hors chaîne), aucun .sql
//      traîne à la racine, et supabase/ORDRE_MIGRATIONS.md cite les
//      fichiers dans le même ordre. Nouvelle migration = l'ajouter EN FIN
//      de chaîne, dans ce fichier ET dans le manifeste, dans le même
//      changement — sinon ce test échoue, volontairement.
//   7. Rang 15 (C1/C2 audit final) : soutra_is_trusted finale =
//      security invoker + current_user, sans lecture du GUC
//      soutra.trusted ; soutra_helper_allowed finale sans GUC ni
//      current_user ; helpers purs strip_accents/normalize_name
//      accordés à authenticated après leur révocation du rang 14 ;
//      variantes *_internal révoquées à authenticated.
//
// Limites assumées : analyse statique par expressions régulières, pas un
// parseur TypeScript/SQL complet. Un appel RPC dont les arguments ne sont
// pas un objet littéral est signalé « non vérifiable » et fait échouer le
// test : garder les arguments en littéral, c'est ce qui rend le contrat
// vérifiable.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// ─── Ordre canonique des migrations (miroir de supabase/ORDRE_MIGRATIONS.md)
const CANONICAL_SQL = [
  'schema.sql',
  'migration_v4.sql',
  'migration_securite.sql',
  'migration_saspay.sql',
  'migration_expiration_15min.sql',
  'migration_corrections_2026-12-14.sql',
  'migration_validation_avant_paiement.sql',
  'migration_validation_ia.sql',
  'migration_dispatch_yango.sql',
  'migration_piece_recto_verso.sql',
  'migration_reparation_privileges.sql',
  'migration_sans_validation_manuelle_abonnement.sql',
  'migration_corrections_finales_2026-12-14.sql',
  'migration_audit_final_2026-12-14.sql',
  'migration_rang15_2026-12-14.sql',
  'migration_rang16_2026-12-14.sql',
  'migration_rang17_2026-12-15.sql',
  'migration_rang18_2026-12-15.sql',
  'migration_rang19_2026-12-15.sql',
  'migration_rang20_2026-12-15.sql',
  'migration_rang21_2026-12-15.sql',
  'migration_rang22_2026-12-15.sql',
];
// Fichiers supabase/*.sql volontairement HORS chaîne (jamais rejoués dans un
// déploiement) : correctif de données ponctuel déjà exécuté le 12 déc. 2026.
const OFF_CHAIN_SQL = new Set(['annulation_commande_fantome_2026-12-12.sql']);

const EXPECTED_GEMINI_MODEL = 'gemini-3.5-flash-lite';

const failures = [];
const infos = [];
const fail = (section, message) => failures.push({ section, message });
const info = (message) => infos.push(message);

// ─── Utilitaires fichiers / texte ────────────────────────────────────────────

function walk(dir, exts) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir).sort()) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...walk(path, exts));
    else if (exts.some((ext) => entry.endsWith(ext))) out.push(path);
  }
  return out;
}

const read = (path) => readFileSync(path, 'utf8');
const rel = (path) => relative(ROOT, path);
const lineOf = (text, index) => text.slice(0, index).split('\n').length;
const isCommentLine = (text, index) => {
  const start = text.lastIndexOf('\n', index - 1) + 1;
  const line = text.slice(start, text.indexOf('\n', index) === -1 ? undefined : text.indexOf('\n', index));
  return /^\s*(\/\/|\/\*|\*)/.test(line);
};

/** Index du caractère fermant correspondant à text[start] (open), en
 *  ignorant le contenu des chaînes '...', "..." et `...`. -1 si introuvable. */
function balancedEnd(text, start, open, close) {
  let depth = 0;
  let quote = null;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) {
        // '' échappé en SQL
        if (quote === "'" && text[i + 1] === "'") i += 1;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Découpe sur les virgules de premier niveau (hors (), [], {} et chaînes). */
function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let current = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < text.length) current += text[++i];
      else if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") current += text[++i];
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts;
}

/** Retire les commentaires SQL (-- et /* *​/) hors chaînes, en préservant
 *  les retours à la ligne (numéros de ligne inchangés). */
function stripSqlComments(sql) {
  let out = '';
  let quote = null;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1] ?? '';
    if (quote) {
      out += ch;
      if (ch === quote) {
        if (quote === "'" && next === "'") out += sql[++i];
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else if (ch === '-' && next === '-') {
      while (i < sql.length && sql[i] !== '\n') { out += ' '; i += 1; }
      i -= 1;
    } else if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) {
        out += sql[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      out += '  ';
      i += 1;
    } else out += ch;
  }
  return out;
}

// ─── Lecture des sources ─────────────────────────────────────────────────────

const srcFiles = walk(join(ROOT, 'src'), ['.ts', '.tsx'])
  .map((path) => ({ path, text: read(path) }));

const sqlFiles = CANONICAL_SQL.map((name) => {
  const path = join(ROOT, 'supabase', name);
  if (!existsSync(path)) {
    fail('chaîne', `migration canonique introuvable : supabase/${name}`);
    return { name, text: '' };
  }
  return { name, text: stripSqlComments(read(path)) };
});

// ─── 6. Chaîne de migrations / manifeste ─────────────────────────────────────

{
  const onDisk = readdirSync(join(ROOT, 'supabase')).filter((f) => f.endsWith('.sql'));
  for (const file of onDisk) {
    if (!CANONICAL_SQL.includes(file) && !OFF_CHAIN_SQL.has(file)) {
      fail('chaîne',
        `supabase/${file} n'est pas dans l'ordre canonique : l'ajouter EN FIN de chaîne ` +
        `dans scripts/test-contrat-app-sql.mjs ET supabase/ORDRE_MIGRATIONS.md, ` +
        `ou le déplacer dans supabase/archive/ s'il ne doit jamais être appliqué.`);
    }
  }
  const rootSql = readdirSync(ROOT).filter((f) => f.endsWith('.sql'));
  for (const file of rootSql) {
    fail('chaîne',
      `${file} traîne à la racine, hors chaîne : danger s'il est appliqué. ` +
      `Le déplacer dans supabase/archive/ (avec avertissement) ou l'intégrer en fin de chaîne.`);
  }
  const manifestPath = join(ROOT, 'supabase', 'ORDRE_MIGRATIONS.md');
  if (!existsSync(manifestPath)) {
    fail('chaîne', 'supabase/ORDRE_MIGRATIONS.md introuvable (manifeste de l’ordre des migrations).');
  } else {
    const manifest = read(manifestPath);
    let previousPos = -1;
    let previousName = null;
    for (const name of CANONICAL_SQL) {
      const pos = manifest.indexOf(name);
      if (pos === -1) {
        fail('chaîne', `supabase/ORDRE_MIGRATIONS.md ne cite pas ${name}.`);
      } else if (pos < previousPos) {
        fail('chaîne',
          `supabase/ORDRE_MIGRATIONS.md cite ${name} avant ${previousName} : ` +
          `l’ordre du manifeste doit être exactement l’ordre canonique.`);
      }
      if (pos !== -1) { previousPos = pos; previousName = name; }
    }
  }
}

// ─── Modèle SQL : fonctions, tables/colonnes, enum delivery_status ──────────

const TYPE_KEYWORDS = new Set([
  'uuid', 'text', 'integer', 'bigint', 'smallint', 'boolean', 'numeric',
  'decimal', 'real', 'double', 'timestamptz', 'timestamp', 'date', 'time',
  'jsonb', 'json', 'bytea', 'interval', 'inet', 'serial', 'bigserial',
  'character', 'varchar', 'char',
]);

function parseSqlParams(paramText) {
  if (!paramText.trim()) return [];
  return splitTopLevel(paramText).map((raw) => {
    const part = raw.trim().replace(/^(inout|in|out|variadic)\s+/i, '');
    const hasDefault = /\bdefault\b/i.test(part) || part.includes('=');
    const beforeDefault = part.split(/\bdefault\b/i)[0].split('=')[0].trim();
    const tokens = beforeDefault.split(/\s+/);
    if (tokens.length === 1 || TYPE_KEYWORDS.has(tokens[0].toLowerCase())
        || tokens[0].toLowerCase().startsWith('public.')) {
      // Paramètre sans nom (type seul) : impossible à appeler en argument
      // nommé via PostgREST.
      return { name: null, type: beforeDefault.toLowerCase(), hasDefault };
    }
    return {
      name: tokens[0].replace(/^"|"$/g, ''),
      type: tokens.slice(1).join(' ').toLowerCase().replace(/^public\./, ''),
      hasDefault,
    };
  });
}

// nom|types -> définition finale (la dernière dans l'ordre canonique gagne,
// comme CREATE OR REPLACE sur même signature ; les surcharges de types
// différents coexistent).
const sqlFunctions = new Map();
const sqlTables = new Map(); // table -> Set(colonnes)
const deliveryStatusesSql = new Set();

for (const { name: fileName, text } of sqlFiles) {
  // Fonctions
  const fnRe = /create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?([a-z_][a-z0-9_]*)\s*\(/gi;
  for (const match of text.matchAll(fnRe)) {
    const openIdx = match.index + match[0].length - 1;
    const closeIdx = balancedEnd(text, openIdx, '(', ')');
    if (closeIdx === -1) continue;
    const params = parseSqlParams(text.slice(openIdx + 1, closeIdx));
    const key = `${match[1].toLowerCase()}|${params.map((p) => p.type).join(',')}`;
    sqlFunctions.set(key, {
      name: match[1].toLowerCase(),
      params,
      file: fileName,
      line: lineOf(text, match.index),
    });
  }
  // DROP FUNCTION : retire la ou les définitions visées
  const dropRe = /drop\s+function\s+(?:if\s+exists\s+)?(?:public\.)?([a-z_][a-z0-9_]*)\s*(\(([^)]*)\))?/gi;
  for (const match of text.matchAll(dropRe)) {
    const fnName = match[1].toLowerCase();
    if (match[3] !== undefined) {
      const types = parseSqlParams(match[3]).map((p) => p.type).join(',');
      sqlFunctions.delete(`${fnName}|${types}`);
    } else {
      for (const key of [...sqlFunctions.keys()]) {
        if (key.startsWith(`${fnName}|`)) sqlFunctions.delete(key);
      }
    }
  }
  // Tables et colonnes, dans l'ordre d'apparition dans le fichier
  const events = [];
  const createRe = /create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?([a-z_][a-z0-9_]*)\s*\(/gi;
  for (const match of text.matchAll(createRe)) {
    events.push({ index: match.index, kind: 'create', table: match[1].toLowerCase(), match });
  }
  const alterRe = /alter\s+table\s+(?:if\s+exists\s+)?(?:public\.)?([a-z_][a-z0-9_]*)([^;]*);/gi;
  for (const match of text.matchAll(alterRe)) {
    events.push({ index: match.index, kind: 'alter', table: match[1].toLowerCase(), body: match[2] });
  }
  events.sort((a, b) => a.index - b.index);
  for (const event of events) {
    if (!sqlTables.has(event.table)) sqlTables.set(event.table, new Set());
    const columns = sqlTables.get(event.table);
    if (event.kind === 'create') {
      const openIdx = event.match.index + event.match[0].length - 1;
      const closeIdx = balancedEnd(text, openIdx, '(', ')');
      if (closeIdx === -1) continue;
      for (const def of splitTopLevel(text.slice(openIdx + 1, closeIdx))) {
        const first = def.trim().split(/\s+/)[0]?.replace(/^"|"$/g, '').toLowerCase();
        if (!first) continue;
        if (['constraint', 'primary', 'unique', 'check', 'foreign', 'exclude', 'like'].includes(first)) continue;
        columns.add(first);
      }
    } else {
      for (const m of event.body.matchAll(/add\s+column\s+(?:if\s+not\s+exists\s+)?"?([a-z_][a-z0-9_]*)"?/gi)) {
        columns.add(m[1].toLowerCase());
      }
      for (const m of event.body.matchAll(/drop\s+column\s+(?:if\s+exists\s+)?"?([a-z_][a-z0-9_]*)"?/gi)) {
        columns.delete(m[1].toLowerCase());
      }
      for (const m of event.body.matchAll(/rename\s+column\s+"?([a-z_][a-z0-9_]*)"?\s+to\s+"?([a-z_][a-z0-9_]*)"?/gi)) {
        columns.delete(m[1].toLowerCase());
        columns.add(m[2].toLowerCase());
      }
    }
  }
  // Enum delivery_status
  const enumRe = /create\s+type\s+(?:public\.)?delivery_status\s+as\s+enum\s*\(([^)]*)\)/gi;
  for (const match of text.matchAll(enumRe)) {
    for (const value of match[1].matchAll(/'([^']+)'/g)) deliveryStatusesSql.add(value[1]);
  }
  const alterEnumRe = /alter\s+type\s+(?:public\.)?delivery_status\s+add\s+value\s+(?:if\s+not\s+exists\s+)?'([^']+)'/gi;
  for (const match of text.matchAll(alterEnumRe)) deliveryStatusesSql.add(match[1]);
}

const overloadsOf = (name) => [...sqlFunctions.values()].filter((f) => f.name === name);

// ─── 1. RPC appelées depuis src/ ─────────────────────────────────────────────

function parseObjectKeys(objectText) {
  // objectText = intérieur de { ... }
  const keys = [];
  let unverifiable = null;
  for (const part of splitTopLevel(objectText)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('...')) { unverifiable = `spread ${trimmed.slice(0, 30)}…`; continue; }
    const keyMatch = trimmed.match(/^['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*:/)
      ?? trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)$/);
    if (keyMatch) keys.push(keyMatch[1]);
    else unverifiable = `clé illisible « ${trimmed.slice(0, 30)} »`;
  }
  return { keys, unverifiable };
}

function checkRpcCall(site, name, argKeys) {
  const overloads = overloadsOf(name);
  if (overloads.length === 0) {
    fail('RPC', `${site} rpc('${name}') : aucune fonction ${name} dans la chaîne SQL canonique.`);
    return false;
  }
  const compatible = overloads.some((fn) => {
    const paramNames = fn.params.map((p) => p.name);
    const required = fn.params.filter((p) => !p.hasDefault).map((p) => p.name);
    return argKeys.every((k) => paramNames.includes(k))
      && required.every((r) => r !== null && argKeys.includes(r));
  });
  if (compatible) return true;
  // Diagnostic contre la définition la plus proche
  const scored = overloads.map((fn) => {
    const paramNames = fn.params.map((p) => p.name).filter(Boolean);
    return {
      fn,
      unknown: argKeys.filter((k) => !paramNames.includes(k)),
      missing: fn.params.filter((p) => !p.hasDefault && !argKeys.includes(p.name))
        .map((p) => p.name ?? `(sans nom : ${p.type})`),
    };
  }).sort((a, b) => (a.unknown.length + a.missing.length) - (b.unknown.length + b.missing.length));
  const best = scored[0];
  const signature = `${name}(${best.fn.params.map((p) => p.name ?? p.type).join(', ')})`;
  const details = [
    best.unknown.length ? `argument(s) inconnu(s) côté SQL : ${best.unknown.join(', ')}` : null,
    best.missing.length ? `paramètre(s) requis manquant(s) : ${best.missing.join(', ')}` : null,
  ].filter(Boolean).join(' ; ');
  fail('RPC',
    `${site} rpc('${name}', { ${argKeys.join(', ')} }) incompatible avec la définition finale ` +
    `${signature} [supabase/${best.fn.file}:${best.fn.line}] — ${details}. ` +
    `PostgREST refusera cet appel.`);
  return false;
}

let rpcCallCount = 0;
const rpcNames = new Set();

for (const { path, text } of srcFiles) {
  const callRe = /\b(rpcTry|rpc)\s*\(\s*(['"])([a-z_][a-z0-9_]*)\2/g;
  for (const match of text.matchAll(callRe)) {
    if (isCommentLine(text, match.index)) continue;
    const [, helper, , name] = match;
    const site = `${rel(path)}:${lineOf(text, match.index)}`;
    rpcCallCount += 1;
    rpcNames.add(name);
    let i = match.index + match[0].length;
    while (/\s/.test(text[i] ?? '')) i += 1;
    if (text[i] === ')') { checkRpcCall(site, name, []); continue; }
    if (text[i] !== ',') {
      fail('RPC', `${site} rpc('${name}'…) : forme d’appel non reconnue, contrat non vérifiable.`);
      continue;
    }
    i += 1;
    while (/\s/.test(text[i] ?? '')) i += 1;
    if (helper === 'rpcTry' && text[i] === '[') {
      const end = balancedEnd(text, i, '[', ']');
      const variants = splitTopLevel(text.slice(i + 1, end))
        .map((v) => v.trim())
        .filter((v) => v.startsWith('{'))
        .map((v) => parseObjectKeys(v.slice(1, balancedEnd(v, 0, '{', '}'))));
      if (variants.length === 0 || variants.some((v) => v.unverifiable)) {
        fail('RPC', `${site} rpcTry('${name}', […]) : variantes non vérifiables statiquement.`);
        continue;
      }
      // Accepté si une variante correspond exactement, sans émettre d'échec
      // pour les variantes de repli volontairement essayées avant.
      const before = failures.length;
      const ok = variants.some((v) => {
        const mark = failures.length;
        const result = checkRpcCall(site, name, v.keys);
        failures.length = mark; // diagnostic seulement si toutes échouent
        return result;
      });
      if (!ok) {
        failures.length = before;
        checkRpcCall(site, name, variants[0].keys);
        fail('RPC', `${site} rpcTry('${name}') : aucune des ${variants.length} variantes ` +
          `(${variants.map((v) => `{${v.keys.join(', ')}}`).join(' / ')}) ne correspond au SQL.`);
      }
      continue;
    }
    if (text[i] === '{') {
      const end = balancedEnd(text, i, '{', '}');
      const { keys, unverifiable } = parseObjectKeys(text.slice(i + 1, end));
      if (unverifiable) {
        fail('RPC', `${site} rpc('${name}', {…}) : arguments non vérifiables statiquement (${unverifiable}). ` +
          `Garder un objet littéral à clés explicites.`);
        continue;
      }
      checkRpcCall(site, name, keys);
      continue;
    }
    fail('RPC', `${site} rpc('${name}', …) : arguments non littéraux, contrat non vérifiable statiquement. ` +
      `Passer un objet littéral à clés explicites.`);
  }
}
info(`RPC : ${rpcCallCount} appels dans src/, ${rpcNames.size} fonctions distinctes.`);

// ─── 2. Statuts de livraison ─────────────────────────────────────────────────

{
  const appStatuses = new Map(); // statut -> site
  const typesFile = srcFiles.find((f) => rel(f.path) === 'src/types.ts');
  const union = typesFile?.text.match(/export\s+type\s+DeliveryStatus\s*=([\s\S]*?);/);
  if (!union) {
    fail('statuts', 'type DeliveryStatus introuvable dans src/types.ts : statuts non vérifiables.');
  } else {
    // Retirer les commentaires // (leurs apostrophes fausseraient les
    // chaînes) et ne garder que des identifiants de statut plausibles.
    const unionClean = union[1].split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
    for (const m of unionClean.matchAll(/'([a-z][a-z0-9_]*)'/g)) {
      appStatuses.set(m[1], `src/types.ts:${lineOf(typesFile.text, union.index)}`);
    }
  }
  for (const { path, text } of srcFiles) {
    // Déclaration seulement : les libellés défensifs de repli (ui.tsx
    // StatusBadge : restitution/en_restitution/probleme…) tolèrent un statut
    // serveur inconnu à l'affichage, ce ne sont pas des statuts du contrat.
    const labels = text.match(/const\s+STATUS_LABELS\b[^=]*=\s*\{([\s\S]*?)\};/);
    if (labels) {
      for (const m of labels[1].matchAll(/^\s*([a-z_][a-z0-9_]*)\s*:/gm)) {
        if (!appStatuses.has(m[1])) appStatuses.set(m[1], `${rel(path)}:${lineOf(text, labels.index)}`);
      }
    }
    const active = text.match(/const\s+ACTIVE_STATUSES\b[^=]*=\s*\[([^\]]*)\]/);
    if (active) {
      for (const m of active[1].matchAll(/'([^']+)'/g)) {
        if (!appStatuses.has(m[1])) appStatuses.set(m[1], `${rel(path)}:${lineOf(text, active.index)}`);
      }
    }
  }
  if (deliveryStatusesSql.size === 0) {
    fail('statuts', 'enum delivery_status introuvable dans la chaîne SQL.');
  }
  for (const [status, site] of appStatuses) {
    if (!deliveryStatusesSql.has(status)) {
      fail('statuts',
        `statut « ${status} » utilisé dans l’app (${site}) absent de l’enum SQL delivery_status ` +
        `(${[...deliveryStatusesSql].join(', ')}) : ajouter un ALTER TYPE ... ADD VALUE dans une ` +
        `migration en fin de chaîne, sinon chaque chargement/écriture avec ce statut casse.`);
    }
  }
  const unused = [...deliveryStatusesSql].filter((s) => !appStatuses.has(s));
  info(`Statuts livraison : app [${[...appStatuses.keys()].join(', ')}] ; ` +
    `SQL [${[...deliveryStatusesSql].join(', ')}]` +
    (unused.length ? ` ; présents en SQL mais pas dans l’app : ${unused.join(', ')}` : '') + '.');
}

// ─── 3. Colonnes sélectionnées explicitement ─────────────────────────────────

const COLS_TABLE = {
  PROFILE: 'profiles', COURIER: 'couriers', SUBSCRIPTION: 'subscriptions',
  DELIVERY: 'deliveries', RATING: 'ratings', ADDRESS: 'saved_addresses',
  SUPPORT: 'support_reports', BUSINESS: 'business_requests',
  REFERRAL: 'referrals', PROMO: 'promo_codes', POSITION: 'courier_positions',
};
const allSqlColumns = new Set([...sqlTables.values()].flatMap((s) => [...s]));
const columnFailures = new Map(); // table.colonne -> sites[]
let columnCheckCount = 0;

function checkColumn(site, table, column) {
  columnCheckCount += 1;
  const col = column.toLowerCase();
  if (table) {
    if (!sqlTables.has(table)) {
      const key = `${table}.*`;
      if (!columnFailures.has(key)) columnFailures.set(key, []);
      columnFailures.get(key).push(`${site} (table ${table} absente du schéma SQL)`);
      return;
    }
    if (sqlTables.get(table).has(col)) return;
    const key = `${table}.${col}`;
    if (!columnFailures.has(key)) columnFailures.set(key, []);
    columnFailures.get(key).push(site);
  } else if (!allSqlColumns.has(col)) {
    const key = `?.${col}`;
    if (!columnFailures.has(key)) columnFailures.set(key, []);
    columnFailures.get(key).push(`${site} (table non identifiable, colonne absente de tout le schéma)`);
  }
}

function checkSelectList(site, table, listText) {
  const cleaned = listText.replace(/\$\{[^}]*\}/g, ' '); // interpolations de constantes
  for (const rawItem of splitTopLevel(cleaned)) {
    const item = rawItem.trim();
    if (!item) continue;
    if (item === '*') {
      fail('colonnes', `${site} select('*') interdit : colonnes sensibles, sélectionner explicitement.`);
      continue;
    }
    const embedded = item.match(/^([a-z_][a-z0-9_]*)!(?:inner|left)\(([^)]*)\)$/i)
      ?? item.match(/^([a-z_][a-z0-9_]*)\(([^)]*)\)$/i);
    if (embedded) {
      for (const inner of splitTopLevel(embedded[2])) {
        const col = inner.trim().split(':').pop().trim();
        if (/^[a-z_][a-z0-9_]*$/i.test(col)) checkColumn(site, embedded[1].toLowerCase(), col);
      }
      continue;
    }
    const col = item.split(':').pop().split('::')[0].trim();
    if (/^[a-z_][a-z0-9_]*$/i.test(col)) checkColumn(site, table, col);
    else if (col) info(`Colonne non analysée à ${site} : « ${item} ».`);
  }
}

let dynamicSelectCount = 0;
for (const { path, text } of srcFiles) {
  // Constantes *_COLS = '...' (et templates `...`)
  const colsRe = /const\s+([A-Z]+)_COLS(?:_EXTRA|_LEGACY)?\s*=\s*(['"`])((?:(?!\2)[\s\S])*?)\2/g;
  for (const match of text.matchAll(colsRe)) {
    const site = `${rel(path)}:${lineOf(text, match.index)}`;
    const table = COLS_TABLE[match[1]] ?? null;
    if (!table) info(`Constante ${match[1]}_COLS à ${site} : table inconnue du test, contrôle global seulement.`);
    checkSelectList(site, table, match[3]);
  }
  // .select('...') littéraux ; table = dernier .from('...') du même énoncé
  const selectRe = /\.select\(\s*(['"`])((?:(?!\1)[\s\S])*?)\1/g;
  for (const match of text.matchAll(selectRe)) {
    if (isCommentLine(text, match.index)) continue;
    const site = `${rel(path)}:${lineOf(text, match.index)}`;
    const before = text.slice(Math.max(0, match.index - 900), match.index);
    const fromMatches = [...before.matchAll(/\.from\(\s*['"]([a-z_][a-z0-9_]*)['"]\s*\)/g)];
    let table = null;
    if (fromMatches.length) {
      const last = fromMatches[fromMatches.length - 1];
      const between = before.slice(last.index + last[0].length);
      if (!between.includes(';')) table = last[1].toLowerCase();
    }
    checkSelectList(site, table, match[2]);
  }
  dynamicSelectCount += [...text.matchAll(/\.select\(\s*[A-Za-z_$]/g)].length;
}
for (const [key, sites] of columnFailures) {
  fail('colonnes',
    `colonne sélectionnée absente du schéma/migrations : ${key} — vue à ${sites[0]}` +
    (sites.length > 1 ? ` (+${sites.length - 1} autre(s) endroit(s))` : '') +
    `. PostgREST refusera la requête entière.`);
}
info(`Colonnes : ${columnCheckCount} sélections explicites vérifiées ` +
  `(${dynamicSelectCount} select() à argument variable, couverts via les constantes *_COLS quand ce sont elles).`);

// ─── 4. Chaînes / comportements interdits dans src/ ──────────────────────────

{
  const forbidden = [
    {
      label: 'bouton de vérification manuelle (la validation IA est automatique, sans bouton)',
      re: /\b(?:re)?lancer la vérification\b/i,
    },
    {
      label: 'validation manuelle d’abonnement (activation automatique SasPay uniquement)',
      re: /Valider \+30/,
    },
    {
      label: 'code de confirmation à 4 chiffres (le serveur exige 6 chiffres)',
      re: /\b(?:4|quatre) chiffres\b/i,
    },
  ];
  for (const { path, text } of srcFiles) {
    const lines = text.split('\n');
    lines.forEach((line, idx) => {
      if (/^\s*(\/\/|\/\*|\*)/.test(line)) return;
      for (const { label, re } of forbidden) {
        if (re.test(line)) {
          fail('interdits', `${rel(path)}:${idx + 1} contient « ${line.trim().slice(0, 90)} » — ${label}.`);
        }
      }
      // Saisie du code tronquée / bornée à 4
      if (/code/i.test(line) && (/\.slice\(\s*0\s*,\s*4\s*\)/.test(line) || /maxLength=\{?4\b/.test(line))) {
        fail('interdits',
          `${rel(path)}:${idx + 1} borne la saisie du code à 4 chiffres (« ${line.trim().slice(0, 90)} ») ` +
          `alors que le serveur génère/compare un code à 6 chiffres.`);
      }
    });
    // Génération du code à 4 chiffres
    const gen = text.match(/function\s+newConfirmationCode\s*\([^)]*\)\s*(?::\s*[^{]+)?\{/);
    if (gen) {
      const openIdx = gen.index + gen[0].length - 1;
      const closeIdx = balancedEnd(text, openIdx, '{', '}');
      const body = text.slice(openIdx, closeIdx === -1 ? undefined : closeIdx);
      if (/\b1000\b/.test(body) || /\b9000\b/.test(body)
          || /\.slice\(\s*0\s*,\s*4\s*\)/.test(body) || /padStart\(\s*4\b/.test(body)) {
        fail('interdits',
          `${rel(path)}:${lineOf(text, gen.index)} newConfirmationCode() génère un code à 4 chiffres ` +
          `(« ${body.replace(/\s+/g, ' ').trim().slice(0, 90)} ») alors que le garde serveur ` +
          `remplace tout code non conforme à ^[0-9]{6}$ : le client annoncerait un code différent ` +
          `du code serveur. Générer 6 chiffres (ou laisser le serveur générer).`);
      }
    }
  }
}

// ─── 5. Modèle Gemini par défaut dans les Edge Functions ─────────────────────

{
  const fnFiles = walk(join(ROOT, 'supabase', 'functions'), ['.ts'])
    .filter((p) => !p.endsWith('.test.ts'))
    .map((path) => ({ path, text: read(path) }));
  let defaultFound = false;
  for (const { path, text } of fnFiles) {
    const reportedLines = new Set();
    // Constantes de modèle : const DEFAULT_GEMINI_MODEL = 'gemini-…'
    const modelConsts = new Map();
    for (const match of text.matchAll(/const\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*['"](gemini-[^'"]+)['"]/g)) {
      modelConsts.set(match[1], match[2]);
      if (match[2] !== EXPECTED_GEMINI_MODEL) {
        reportedLines.add(lineOf(text, match.index));
        fail('Gemini',
          `${rel(path)}:${lineOf(text, match.index)} constante ${match[1]} = « ${match[2]} » ` +
          `≠ ${EXPECTED_GEMINI_MODEL}.`);
      } else if ((text.match(new RegExp(`\\b${match[1]}\\b`, 'g')) ?? []).length > 1) {
        defaultFound = true; // constante du bon modèle, effectivement utilisée
      }
    }
    // Repli explicite : GEMINI_MODEL ?? 'gemini-…' ou ?? CONSTANTE
    // (?? '' = simple garde chaîne vide, pas un modèle : ignoré).
    for (const match of text.matchAll(/GEMINI_MODEL['"]?\s*\)?\s*(?:\?\?|\|\|)\s*(?:['"]([^'"]*)['"]|([A-Za-z_][A-Za-z0-9_]*))/g)) {
      const literal = match[1];
      const ident = match[2];
      if (literal === '') continue;
      const resolved = literal ?? modelConsts.get(ident);
      if (resolved === undefined) {
        fail('Gemini',
          `${rel(path)}:${lineOf(text, match.index)} repli GEMINI_MODEL sur ${ident}, ` +
          `constante introuvable dans le fichier : défaut non vérifiable.`);
      } else if (resolved !== EXPECTED_GEMINI_MODEL) {
        reportedLines.add(lineOf(text, match.index));
        fail('Gemini',
          `${rel(path)}:${lineOf(text, match.index)} modèle par défaut « ${resolved} » ` +
          `≠ ${EXPECTED_GEMINI_MODEL} : sans le secret GEMINI_MODEL, la validation IA tombe ` +
          `sur un modèle fermé/indisponible et aucun dossier n’est validé.`);
      } else {
        defaultFound = true;
      }
    }
    // Tout autre littéral de modèle dans le CODE (les commentaires peuvent
    // citer l'ancien modèle pour expliquer le correctif) doit être le bon.
    for (const match of text.matchAll(/gemini-[a-z0-9][a-z0-9.-]*/gi)) {
      if (isCommentLine(text, match.index)) continue;
      if (reportedLines.has(lineOf(text, match.index))) continue;
      if (match[0].toLowerCase() !== EXPECTED_GEMINI_MODEL) {
        fail('Gemini',
          `${rel(path)}:${lineOf(text, match.index)} modèle « ${match[0]} » dans le code ` +
          `≠ ${EXPECTED_GEMINI_MODEL}.`);
      }
    }
  }
  if (!defaultFound) {
    fail('Gemini',
      `aucun défaut explicite ${EXPECTED_GEMINI_MODEL} trouvé dans supabase/functions/ ` +
      `(GEMINI_MODEL ?? '…' ou constante utilisée) : le modèle par défaut doit être ` +
      `dans le code, pas seulement en secret de production.`);
  }
}

// ─── 7. Rang 15 : confiance non posable (C1) + helpers purs (C2) ────────────

{
  // Dernière définition d'une fonction dans la chaîne (commentaires déjà
  // retirés) : texte entre son CREATE et le $$ fermant du corps.
  const lastDefinition = (name) => {
    let found = null;
    for (const { name: fileName, text } of sqlFiles) {
      const re = new RegExp(
        `create\\s+(?:or\\s+replace\\s+)?function\\s+(?:public\\.)?${name}\\s*\\(`, 'gi');
      for (const match of text.matchAll(re)) {
        const bodyStart = text.indexOf('$$', match.index);
        const bodyEnd = bodyStart === -1 ? -1 : text.indexOf('$$', bodyStart + 2);
        found = {
          file: fileName,
          text: text.slice(match.index, bodyEnd === -1 ? undefined : bodyEnd + 2),
        };
      }
    }
    return found;
  };

  const isTrusted = lastDefinition('soutra_is_trusted');
  if (!isTrusted) {
    fail('rang15', 'soutra_is_trusted introuvable dans la chaîne SQL.');
  } else {
    if (!/security\s+invoker/i.test(isTrusted.text)) {
      fail('rang15',
        `soutra_is_trusted finale [supabase/${isTrusted.file}] n'est pas SECURITY INVOKER : ` +
        `en security definer, current_user vaut toujours le propriétaire et la confiance ` +
        `d'écriture devient toujours vraie (faille C1 rouverte).`);
    }
    if (!/current_user/i.test(isTrusted.text)) {
      fail('rang15',
        `soutra_is_trusted finale [supabase/${isTrusted.file}] ne repose pas sur current_user : ` +
        `la confiance doit distinguer écriture directe API (anon/authenticated) et ` +
        `fonction security definer (propriétaire).`);
    }
    if (/soutra\.trusted/i.test(isTrusted.text)) {
      fail('rang15',
        `soutra_is_trusted finale [supabase/${isTrusted.file}] lit encore le GUC soutra.trusted : ` +
        `posé par les RPC et jamais remis à false, il neutralise les triggers dans la même ` +
        `transaction (GraphQL fonction + mutation, faille C1).`);
    }
  }

  const helperAllowed = lastDefinition('soutra_helper_allowed');
  if (!helperAllowed) {
    fail('rang15', 'soutra_helper_allowed introuvable dans la chaîne SQL.');
  } else if (/soutra\.trusted|soutra_is_trusted|current_user/i.test(helperAllowed.text)) {
    fail('rang15',
      `soutra_helper_allowed finale [supabase/${helperAllowed.file}] dépend du GUC, de ` +
      `soutra_is_trusted ou de current_user : appelée depuis des helpers security definer, ` +
      `elle rendrait l'éligibilité d'autrui à tout authenticated (faille C1, volet lecture). ` +
      `Garde attendue : soi-même / admin / service_role / sans JWT.`);
  }

  // C2 : le grant aux helpers purs doit venir APRÈS la révocation du
  // rang 14, donc dans le dernier fichier de la chaîne.
  const lastFile = sqlFiles[sqlFiles.length - 1];
  for (const helper of ['soutra_strip_accents', 'soutra_normalize_name']) {
    const grantRe = new RegExp(
      `grant\\s+execute\\s+on\\s+function\\s+(?:public\\.)?${helper}\\s*\\(text\\)[^;]*\\bauthenticated\\b`, 'i');
    if (!grantRe.test(lastFile.text)) {
      fail('rang15',
        `${helper}(text) n'est pas accordée à authenticated dans supabase/${lastFile.name} : ` +
        `les triggers security invoker en écriture directe (ville canonique) échouent en ` +
        `permission denied et le client ne peut pas créer de course (faille C2).`);
    }
  }
  for (const internal of [
    'soutra_courier_can_accept_internal',
    'soutra_courier_can_take_delivery_internal',
  ]) {
    const revokeRe = new RegExp(
      `revoke\\s+all\\s+on\\s+function\\s+(?:public\\.)?${internal}\\s*\\([^)]*\\)[^;]*\\bauthenticated\\b`, 'i');
    if (!revokeRe.test(lastFile.text)) {
      fail('rang15',
        `${internal} n'est pas révoquée à authenticated dans supabase/${lastFile.name} : ` +
        `la variante interne sans garde d'appelant doit rester inatteignable aux rôles API.`);
    }
  }
  info('Rang 15 : is_trusted invoker/current_user sans GUC, helper_allowed ' +
    'explicite, helpers purs accordés, variantes internes révoquées.');
}

// ─── Rapport ─────────────────────────────────────────────────────────────────

console.log('SOUTRAMOTOR — test de contrat app ↔ SQL');
console.log(`Chaîne SQL canonique : ${CANONICAL_SQL.length} fichiers ; ` +
  `${sqlFunctions.size} définitions de fonctions finales ; ${sqlTables.size} tables.`);
for (const message of infos) console.log(`  · ${message}`);
if (failures.length === 0) {
  console.log('\n✓ Contrat app ↔ SQL cohérent (RPC, statuts, colonnes, interdits, Gemini, chaîne).');
  process.exit(0);
}
const bySection = new Map();
for (const { section, message } of failures) {
  if (!bySection.has(section)) bySection.set(section, []);
  bySection.get(section).push(message);
}
for (const [section, messages] of bySection) {
  console.log(`\n✗ ${section} — ${messages.length} incohérence(s) :`);
  for (const message of messages) console.log(`  - ${message}`);
}
console.log(`\nÉCHEC : ${failures.length} incohérence(s) de contrat. ` +
  `Corriger le code ou ajouter une migration en fin de chaîne (voir supabase/ORDRE_MIGRATIONS.md), ` +
  `puis relancer : node scripts/test-contrat-app-sql.mjs`);
process.exit(1);
