-- Annulation de la commande fantôme SOUTRAMOTOR (décision Marc, 12 déc. 2026)
-- Livraison du 11 déc. 2026 17h22, Angré → Plateau, colis « Bateau », 1 750 F,
-- prioritaire, toujours 'en_attente'. À exécuter dans le SQL Editor Supabase
-- (projet qvnhtxsyyjlzgujxhwap) connecté en admin, ou via l'app en compte admin.
-- Le statut 'annulee' est celui utilisé par l'app (store.tsx cancelDelivery).

update public.deliveries
set status = 'annulee'
where status = 'en_attente'
  and price = 1750
  and parcel_description ilike '%bateau%'
  and created_at >= '2026-12-11 16:00:00+00'
  and created_at <  '2026-12-11 19:00:00+00'
returning id, status, price, parcel_description, created_at;

-- Vérification : plus aucune demande en attente ne doit subsister.
select id, status, price, parcel_description, created_at
from public.deliveries
where status = 'en_attente';
