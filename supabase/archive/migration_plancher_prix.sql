-- ═══════════════════════════════════════════════════════════════════════════
-- ⛔ ARCHIVE — NE PAS APPLIQUER. Fichier HORS CHAÎNE, conservé pour
-- l'historique seulement (déplacé de la racine le 14 déc. 2026, audit
-- complet n°2). Voir supabase/ORDRE_MIGRATIONS.md.
--
-- Ancien plancher de prix par trigger de REJET (audit du 2 déc. 2026).
-- REMPLACÉ par le plancher serveur de migration_dispatch_yango.sql
-- (n°9 de la chaîne canonique), qui relève le prix au plancher au lieu
-- de rejeter l'insertion. Appliquer ce fichier ajouterait un second
-- mécanisme contradictoire (rejets de courses honnêtes possibles) et
-- réintroduirait une fonction/trigger que la chaîne ne connaît pas.
-- Toute évolution du plancher = nouvelle migration en fin de chaîne.
-- ═══════════════════════════════════════════════════════════════════════════

-- ═══════════════════════════════════════════════════════════════════════════
-- SOUTRAMOTOR — Plancher de prix des livraisons, côté SERVEUR
-- (Audit de fiabilité du 2026-12-02, point CRITIQUE)
--
-- Problème : le prix d'une livraison n'était calculé que dans le navigateur
-- (src/lib/geo.ts : plafond-50 de 600 + 90 × km routiers, minimum 800 F) et
-- la base n'exigeait que price >= 0. Un client modifié pouvait donc créer
-- une course à 0 F, au détriment du livreur.
--
-- Correctif : déclencheur BEFORE INSERT qui recalcule un prix PLANCHER
-- depuis les coordonnées de la course. La distance à vol d'oiseau est
-- toujours inférieure ou égale à la distance routière utilisée par l'app,
-- donc le prix honnête de l'app est toujours >= ce plancher (le facteur
-- 0,9 ajoute une marge contre le bruit GPS/géocodage). Toute insertion
-- sous le plancher — ou sous le minimum officiel de 800 F — est rejetée.
--
-- Le prix reste ensuite figé : un déclencheur existant
-- (protect_delivery_columns) rétablit déjà new.price := old.price en UPDATE.
-- ═══════════════════════════════════════════════════════════════════════════

create or replace function public.enforce_delivery_price_floor()
returns trigger
language plpgsql
as $$
declare
  lat1 double precision := radians(new.pickup_lat);
  lat2 double precision := radians(new.dropoff_lat);
  dlat double precision := radians(new.dropoff_lat - new.pickup_lat);
  dlng double precision := radians(new.dropoff_lng - new.pickup_lng);
  a double precision;
  km double precision;
  floor_price integer;
begin
  -- Sans coordonnées exploitables, on exige au moins le minimum officiel.
  if new.pickup_lat is null or new.pickup_lng is null
     or new.dropoff_lat is null or new.dropoff_lng is null then
    if new.price < 800 then
      raise exception 'Prix inférieur au minimum de 800 F';
    end if;
    return new;
  end if;

  -- Distance à vol d'oiseau (haversine), en km.
  a := sin(dlat / 2) ^ 2 + cos(lat1) * cos(lat2) * sin(dlng / 2) ^ 2;
  km := 6371 * 2 * asin(least(1, sqrt(a)));

  -- Même formule que l'app, sur la distance à vol d'oiseau × 0,9.
  floor_price := (ceil((600 + 90 * km * 0.9) / 50.0) * 50)::integer;
  if floor_price < 800 then
    floor_price := 800;
  end if;

  if new.price < floor_price then
    raise exception 'Prix % F inférieur au plancher autorisé % F pour cette distance', new.price, floor_price;
  end if;
  return new;
end;
$$;

drop trigger if exists deliveries_price_floor on public.deliveries;
create trigger deliveries_price_floor
  before insert on public.deliveries
  for each row execute function public.enforce_delivery_price_floor();
