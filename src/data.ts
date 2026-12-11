import type { City } from './types';

// ─── Villes couvertes : Abidjan + toute la Côte d'Ivoire ─────────────────────
export const CITIES: City[] = [
  { name: 'Abidjan', center: { lat: 5.3599, lng: -4.0083 }, zoom: 12 },
  { name: 'Bouaké', center: { lat: 7.6906, lng: -5.0300 }, zoom: 13 },
  { name: 'Yamoussoukro', center: { lat: 6.8276, lng: -5.2893 }, zoom: 13 },
  { name: 'San Pedro', center: { lat: 4.7485, lng: -6.6363 }, zoom: 13 },
  { name: 'Korhogo', center: { lat: 9.4580, lng: -5.6296 }, zoom: 13 },
  { name: 'Daloa', center: { lat: 6.8774, lng: -6.4503 }, zoom: 13 },
];

export const ABIDJAN_AREAS = [
  'Cocody', 'Plateau', 'Yopougon', 'Treichville', 'Marcory',
  'Abobo', 'Adjamé', 'Koumassi', 'Port-Bouët', 'Attécoubé', 'Bingerville',
];

// Note : les anciennes données d'exemple (seed localStorage de la v1 démo)
// ont été retirées — en production, toutes les données vivent dans Supabase.
