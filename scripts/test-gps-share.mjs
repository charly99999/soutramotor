// SOUTRAMOTOR — Tests GPS / localisation partagée (audit post-GPS).
// Lancer : npx esbuild scripts/test-gps-share.mjs --bundle --platform=node --format=esm --outfile=/tmp/test-gps-share.bundle.mjs && node /tmp/test-gps-share.bundle.mjs
import assert from 'node:assert/strict';
import {
  buildShareLink,
  isShortMapsLink,
  parseSharedLocationText,
} from '../src/lib/shareLocation.ts';
import {
  deliveryDistanceError,
  findArea,
  geocodeAddressDetailed,
  isPointInCity,
  serverPriceFloor,
} from '../src/lib/geo.ts';

let passed = 0;
async function check(name, fn) {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}
const near = (p, lat, lng) => {
  assert.ok(p, 'point absent');
  assert.ok(Math.abs(p.point.lat - lat) < 1e-6, `${p.point.lat} != ${lat}`);
  assert.ok(Math.abs(p.point.lng - lng) < 1e-6, `${p.point.lng} != ${lng}`);
};

await check('lien SOUTRAMOTOR ?lat=&lng=&cible=', () => {
  near(parseSharedLocationText(
    'https://www.soutramotor.com/?lat=5.3599&lng=-4.0083&cible=livraison'),
  5.3599, -4.0083);
  assert.equal(parseSharedLocationText(
    'https://www.soutramotor.com/?lat=5.3599&lng=-4.0083&cible=livraison',
  ).target, 'dropoff');
});

await check('texte WhatsApp avec lien noyé dans une phrase', () => {
  near(parseSharedLocationText(
    '📍 Voici ma position : https://www.google.com/maps?q=5.35,-4.02 viens vite'),
  5.35, -4.02);
});

await check('geo:0,0?q=lat,lng : le point est dans q, pas le placeholder', () => {
  near(parseSharedLocationText('geo:0,0?q=5.3599,-4.0083'), 5.3599, -4.0083);
  near(parseSharedLocationText('position geo:0,0?q=5.35,-4.02 (Angré) merci'),
    5.35, -4.02);
});

await check('geo:lat,lng direct', () => {
  near(parseSharedLocationText('geo:5.35,-4.02'), 5.35, -4.02);
});

await check('pin Maps !3d!4d prioritaire sur @ (centre de carte)', () => {
  near(parseSharedLocationText(
    'https://www.google.com/maps/place/X/@5.30,-4.00,15z/data=!3d5.3599!4d-4.0083'),
  5.3599, -4.0083);
});

await check('@ seul en dernier recours', () => {
  near(parseSharedLocationText(
    'https://www.google.com/maps/@5.3599,-4.0083,15z'), 5.3599, -4.0083);
});

await check('coordonnées brutes précédées de texte', () => {
  near(parseSharedLocationText('je suis ici 5.3599, -4.0083'), 5.3599, -4.0083);
});

await check('coordonnées brutes hors Côte d’Ivoire rejetées (prix/numéro)', () => {
  assert.equal(parseSharedLocationText('prix 1500, 2000'), null);
  assert.equal(parseSharedLocationText('48.8566, 2.3522'), null); // Paris
});

await check('lien court Maps : non parsé, jamais de point inventé', () => {
  const link = 'https://maps.app.goo.gl/AbCdEf123';
  assert.equal(parseSharedLocationText(link), null);
  assert.equal(isShortMapsLink(link), true);
});

await check('buildShareLink aller-retour', () => {
  const link = buildShareLink({ lat: 5.35, lng: -4.02 }, 'Angré', 'pickup');
  near(parseSharedLocationText(link), 5.35, -4.02);
});

await check('dictionnaire quartiers : exact seulement au géocodage', async () => {
  assert.ok(findArea('Angré'), 'Angré exact');
  assert.ok(findArea('angre'), 'angre normalisé');
  const exact = await geocodeAddressDetailed('Angré', 'Abidjan');
  assert.equal(exact?.kind, 'area_center');
  assert.equal(exact?.label, 'Angré'); // libellé jamais réécrit
  // Adresse détaillée : Nominatim (mocké vide) plutôt que centre écrasé.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => [] });
  try {
    assert.equal(
      await geocodeAddressDetailed('Angré château rue des jardins', 'Abidjan'),
      null);
  } finally {
    globalThis.fetch = realFetch;
  }
});

await check('point hors ville / distance max : erreur avant prix', () => {
  const abidjan = { lat: 5.3599, lng: -4.0083 };
  const bouake = { lat: 7.6906, lng: -5.03 };
  assert.equal(isPointInCity(abidjan, 'Abidjan'), true);
  assert.equal(isPointInCity(bouake, 'Abidjan'), false);
  assert.ok(deliveryDistanceError('Abidjan', abidjan, bouake));
  assert.equal(deliveryDistanceError(
    'Abidjan', abidjan, { lat: 5.37, lng: -4.01 }), null);
});

await check('plancher prix serveur : 10 km = 1 500 / 2 250', () => {
  assert.equal(serverPriceFloor(10, 'standard'), 1500);
  assert.equal(serverPriceFloor(10, 'urgent'), 2250);
});

console.log(`\n${passed} tests GPS/shareLocation OK`);
