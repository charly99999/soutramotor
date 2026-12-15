// ─── Assistant SOUTRAMOTOR ──────────────────────────────────────────────────
// Un vrai dialogue d'assistance, comme dans les grandes applications : on
// pose des questions simples, on comprend le problème, puis on envoie un
// rapport clair sur le WhatsApp de l'équipe — et le rapport reste aussi
// enregistré dans l'application pour le suivi.
//
// Aucun service payant : le dialogue est conduit par l'application elle-même,
// avec des choix rapides et du texte libre. Le rapport part sur WhatsApp en
// un geste, avec l'identité du compte et les détails utiles.
import { useMemo, useRef, useState } from 'react';
import { Send, Loader2 } from 'lucide-react';
import { useStore } from '../store';

type Sujet = 'course' | 'paiement' | 'compte' | 'livreur' | 'autre';

interface Message {
  de: 'assistant' | 'moi';
  texte: string;
}

const SUJETS: Array<{ cle: Sujet; label: string }> = [
  { cle: 'course', label: 'Ma livraison (retard, colis, adresse)' },
  { cle: 'paiement', label: 'Paiement ou abonnement' },
  { cle: 'compte', label: 'Mon compte, code ou mot de passe' },
  { cle: 'livreur', label: 'Je suis livreur / je veux le devenir' },
  { cle: 'autre', label: 'Autre chose' },
];

export default function AssistantChat({
  deliveryId,
  role = 'client',
}: {
  deliveryId?: string;
  role?: 'client' | 'livreur';
}) {
  const store = useStore();
  const { state, currentProfile } = store;
  const [messages, setMessages] = useState<Message[]>([
    {
      de: 'assistant',
      texte:
        "Bonjour, je suis l'assistant SOUTRAMOTOR. Je vais vous poser deux ou trois questions pour comprendre ce qui se passe, puis je transmets un rapport à l'administration SOUTRAMOTOR. Que se passe-t-il ?",
    },
  ]);
  const [etape, setEtape] = useState<'sujet' | 'detail' | 'course' | 'fini'>('sujet');
  const [sujet, setSujet] = useState<Sujet | null>(null);
  const [detail, setDetail] = useState('');
  const [courseChoisie, setCourseChoisie] = useState<string>(deliveryId ?? '');
  const [texte, setTexte] = useState('');
  const [envoi, setEnvoi] = useState(false);
  const [rapport, setRapport] = useState<string>('');
  const [envoye, setEnvoye] = useState(false);
  const finRef = useRef<HTMLDivElement>(null);

  const mesCourses = useMemo(
    () =>
      state.deliveries
        .filter((d) => d.clientId === currentProfile?.id || d.courierId === currentProfile?.id)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 4),
    [state.deliveries, currentProfile?.id],
  );

  const dire = (m: Message) => setMessages((prev) => [...prev, m]);

  const choisirSujet = (cle: Sujet, label: string) => {
    setSujet(cle);
    dire({ de: 'moi', texte: label });
    dire({
      de: 'assistant',
      texte:
        cle === 'course'
          ? "D'accord. Décrivez en quelques mots ce qui ne va pas (par exemple : le livreur est en retard, le colis est abîmé, l'adresse était fausse)."
          : cle === 'paiement'
            ? "D'accord. Dites-moi ce qui s'est passé avec le paiement (montant débité sans abonnement, abonnement non activé, autre)."
            : cle === 'compte'
              ? "D'accord. Dites-moi ce qui bloque (code reçu, mot de passe oublié, numéro changé)."
              : cle === 'livreur'
                ? "D'accord. Dites-moi votre situation (dossier en attente, documents refusés, envie de devenir livreur)."
                : "D'accord. Expliquez-moi le problème en quelques mots.",
    });
    setEtape('detail');
  };

  const validerDetail = () => {
    const d = texte.trim();
    if (d.length < 5) return;
    setDetail(d);
    dire({ de: 'moi', texte: d });
    setTexte('');
    if (sujet === 'course' && mesCourses.length > 0) {
      dire({
        de: 'assistant',
        texte: 'De quelle livraison parlez-vous ? Choisissez-la ci-dessous, ou passez cette question.',
      });
      setEtape('course');
    } else {
      void conclure(d, '');
    }
  };

  const conclure = async (d: string, course: string) => {
    const sujetLabel = SUJETS.find((s) => s.cle === sujet)?.label ?? 'Autre';
    const lignes = [
      'RAPPORT ASSISTANCE SOUTRAMOTOR',
      'Compte : ' + (currentProfile?.name ?? 'inconnu'),
      'Téléphone : ' + (currentProfile?.phone ?? 'inconnu'),
      'Rôle : ' + (role === 'livreur' ? 'livreur' : 'client'),
      'Sujet : ' + sujetLabel,
      'Détail : ' + d,
    ];
    if (course) lignes.push('Livraison : ' + course);
    lignes.push('Date : ' + new Date().toLocaleString('fr-FR'));
    const texteRapport = lignes.join('\n');
    setRapport(texteRapport);
    setEtape('fini');
    setEnvoi(true);
    const ok = await store.submitSupportReport({
      deliveryId: course || null,
      category: sujet ?? 'autre',
      message: '[' + sujetLabel + '] ' + d,
    });
    setEnvoi(false);
    setEnvoye(ok);
    dire({
      de: 'assistant',
      texte: ok
        ? "C'est enregistré : le rapport est arrivé dans l'espace administration. Si c'est urgent, touchez « Appeler l'équipe » ci-dessous."
        : "Le serveur n'a pas confirmé l'enregistrement (connexion ?). Réessayez dans un instant, ou appelez l'équipe si c'est urgent.",
    });
    window.setTimeout(() => finRef.current?.scrollIntoView({ behavior: 'smooth' }), 100);
  };

  const clsMoi = 'self-end max-w-[85%] rounded-2xl rounded-br-md bg-brand text-white text-sm px-3 py-2';
  const clsAss = 'self-start max-w-[85%] rounded-2xl rounded-bl-md bg-white border border-neutral-200 text-neutral-900 text-sm px-3 py-2';

  return (
    <div className="bg-neutral-50 border border-neutral-200 rounded-2xl p-3">
      <div className="flex items-center gap-2 pb-2 border-b border-neutral-200">
        <span className="w-2.5 h-2.5 rounded-full bg-green-500" />
        <p className="font-black text-sm text-neutral-900">Assistant SOUTRAMOTOR</p>
        <span className="text-[10px] font-bold text-neutral-500 ml-auto">en ligne</span>
      </div>

      <div className="flex flex-col gap-2 py-3 max-h-80 overflow-y-auto">
        {messages.map((m, i) => (
          <p key={i} className={m.de === 'moi' ? clsMoi : clsAss}>{m.texte}</p>
        ))}
        {envoi && (
          <p className={clsAss + ' flex items-center gap-2'}>
            <Loader2 className="w-3.5 h-3.5 animate-spin" /> J'enregistre le rapport…
          </p>
        )}
        <div ref={finRef} />
      </div>

      {etape === 'sujet' && (
        <div className="flex flex-col gap-1.5">
          {SUJETS.map((s) => (
            <button
              key={s.cle}
              onClick={() => choisirSujet(s.cle, s.label)}
              className="text-left text-xs font-bold border-2 border-neutral-200 bg-white rounded-xl px-3 py-2.5 active:border-brand"
            >
              {s.label}
            </button>
          ))}
        </div>
      )}

      {etape === 'detail' && (
        <div className="flex items-end gap-2">
          <textarea
            value={texte}
            onChange={(e) => setTexte(e.target.value)}
            rows={2}
            placeholder="Écrivez ici…"
            className="flex-1 border-2 border-neutral-200 rounded-xl px-3 py-2 text-sm outline-none focus:border-brand bg-white"
          />
          <button
            onClick={validerDetail}
            disabled={texte.trim().length < 5}
            className="bg-brand text-white rounded-xl p-3 disabled:opacity-40"
            aria-label="Envoyer"
          >
            <Send className="w-4 h-4" />
          </button>
        </div>
      )}

      {etape === 'course' && (
        <div className="flex flex-col gap-1.5">
          {mesCourses.map((d) => (
            <button
              key={d.id}
              onClick={() => {
                setCourseChoisie(d.id);
                dire({ de: 'moi', texte: 'Livraison ' + d.id.slice(0, 8) + ' · ' + d.pickupLabel + ' → ' + d.dropoffLabel });
                void conclure(detail, d.id);
              }}
              className="text-left text-xs font-bold border-2 border-neutral-200 bg-white rounded-xl px-3 py-2.5 active:border-brand"
            >
              {d.pickupLabel} → {d.dropoffLabel}
            </button>
          ))}
          <button
            onClick={() => { dire({ de: 'moi', texte: 'Aucune de ces livraisons' }); void conclure(detail, ''); }}
            className="text-xs font-bold text-neutral-500 py-2"
          >
            Passer cette question
          </button>
        </div>
      )}

      {etape === 'fini' && (
        <div className="mt-1">
          <div className={`rounded-xl px-3 py-2.5 text-xs font-bold border ${
            envoye ? 'bg-green-50 text-green-800 border-green-200' : 'bg-amber-50 text-amber-900 border-amber-200'}`}>
            {envoye
              ? 'Rapport transmis à l’administration SOUTRAMOTOR. Vous serez contacté ici ou par téléphone.'
              : 'Le serveur n’a pas confirmé l’envoi (connexion ?). Réessayez, ou appelez l’équipe si c’est urgent.'}
          </div>
          <a
            href="tel:+2250565242349"
            className="w-full mt-2 bg-neutral-900 text-white font-black py-3 rounded-xl flex items-center justify-center gap-2"
          >
            📞 Appeler l’équipe — si c’est urgent
          </a>
          <p className="text-[11px] text-neutral-500 text-center mt-1">+225 05 65 24 23 49</p>
        </div>
      )}
    </div>
  );
}
