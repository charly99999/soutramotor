// Tests logique push FCM (aucun réseau, aucune clé réelle).
// Lancer : deno test supabase/functions/send-push/logic.test.ts
import {
  buildFcmMessage,
  classifyFcmResponse,
  isStaleOffer,
  parseServiceAccount,
  type PushNotificationRow,
} from './logic.ts';

function assert(cond: boolean, msg: string) {
  if (!cond) throw new Error(msg);
}

const offer: PushNotificationRow = {
  id: '11111111-1111-1111-1111-111111111111',
  recipient_user_id: '22222222-2222-2222-2222-222222222222',
  delivery_id: '33333333-3333-3333-3333-333333333333',
  kind: 'new_offer',
  title: '🚨 NOUVELLE COURSE SOUTRAMOTOR',
  body: 'Une livraison est disponible près de toi à Abidjan. Prix : 2600 FCFA (100 % pour toi). Ouvre SOUTRAMOTOR pour accepter — 30 secondes.',
  data: { type: 'new_offer', delivery_id: '33333333-3333-3333-3333-333333333333', url: '/?delivery=33333333-3333-3333-3333-333333333333' },
  created_at: new Date().toISOString(),
  attempts: 1,
};

Deno.test('compte de service absent/invalide = null, jamais inventé', () => {
  assert(parseServiceAccount(undefined) === null, 'undefined');
  assert(parseServiceAccount('') === null, 'vide');
  assert(parseServiceAccount('pas du json') === null, 'json');
  assert(parseServiceAccount('{"project_id":"x"}') === null, 'incomplet');
  const ok = parseServiceAccount(JSON.stringify({
    project_id: 'soutramotor-test',
    client_email: 'firebase-adminsdk@test.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n',
  }));
  assert(ok?.projectId === 'soutramotor-test', 'valide');
});

Deno.test('message offre : priorité haute, TTL 30 s, canal courses, lien course', () => {
  const msg = buildFcmMessage('token-abc', 'android', offer) as {
    message: {
      token: string;
      android: { priority: string; ttl: string; notification: { channel_id: string } };
      webpush: { fcm_options: { link: string } };
      data: Record<string, string>;
    };
  };
  assert(msg.message.token === 'token-abc', 'token');
  assert(msg.message.android.priority === 'HIGH', 'priorité');
  assert(msg.message.android.ttl === '30s', 'ttl');
  assert(msg.message.android.notification.channel_id === 'soutramotor_courses', 'canal');
  assert(msg.message.webpush.fcm_options.link.includes('delivery=3333'), 'lien');
  assert(msg.message.data.kind === 'new_offer', 'data kind');
});

Deno.test('aucune donnée sensible dans le message construit', () => {
  const text = JSON.stringify(buildFcmMessage('token-abc', 'web', offer));
  assert(!text.includes('0707070707'), 'pas de téléphone');
  assert(!/confirmation_code|code.{0,10}\d{6}/i.test(text), 'pas de code');
});

Deno.test('classification erreurs FCM', () => {
  assert(classifyFcmResponse(200, '{}') === 'sent', 'sent');
  assert(classifyFcmResponse(404, '{"error":{"status":"UNREGISTERED"}}') === 'invalid_token', 'unregistered');
  assert(classifyFcmResponse(400, 'INVALID_ARGUMENT token') === 'invalid_token', 'invalid token');
  assert(classifyFcmResponse(429, 'QUOTA_EXCEEDED') === 'retry', 'quota');
  assert(classifyFcmResponse(503, 'UNAVAILABLE') === 'retry', '503');
  assert(classifyFcmResponse(400, 'INVALID_ARGUMENT payload') === 'failed', 'payload');
});

Deno.test('offre périmée après 90 s, statut client jamais périmé ainsi', () => {
  const old = { ...offer, created_at: new Date(Date.now() - 120_000).toISOString() };
  assert(isStaleOffer(old, Date.now()) === true, 'stale');
  assert(isStaleOffer(offer, Date.now()) === false, 'fraîche');
  assert(isStaleOffer({ ...old, kind: 'delivery_acceptee' }, Date.now()) === false, 'statut');
});
