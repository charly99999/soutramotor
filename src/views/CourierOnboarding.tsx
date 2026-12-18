import { useState } from 'react';
import { ArrowLeft, ArrowRight, Bike, Camera, CheckCircle2, FileText, ShieldCheck } from 'lucide-react';
import { useStore } from '../store';
import { CITIES } from '../data';
import { requireSupabase } from '../lib/supabase';
import { uploadCourierDocument } from '../lib/documents';

// Inscription livreur guidée, comme dans les applications de livraison
// ivoiriennes : le compte se crée à l'étape 1 (LoginView), puis ce parcours
// conduit les étapes 2 et 3 — documents, puis véhicule — avant de rendre
// l'espace livreur. Rien n'est simulé : l'enregistrement passe par les mêmes
// RPC que l'ancien formulaire (submit_courier_dossier, vérification IA).
type DocKey = 'photo' | 'cnie-recto' | 'cnie-verso' | 'vehicule';

const COULEURS = ['Noir', 'Blanc', 'Rouge', 'Bleu', 'Gris', 'Jaune', 'Vert'];

const DOC_LABELS: Record<Exclude<DocKey, 'vehicule'>, { title: string; hint: string }> = {
  photo: { title: 'Photo de ton visage', hint: 'De face, sans casquette, bien éclairé' },
  'cnie-recto': { title: 'CNIE — recto', hint: 'La face avec ta photo' },
  'cnie-verso': { title: 'CNIE — verso', hint: 'La face avec la bande de lecture' },
};

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('lecture impossible'));
    reader.readAsDataURL(file);
  });
}

function Progress({ step }: { step: number }) {
  return (
    <div className="flex items-center gap-2 mb-4">
      {[1, 2, 3].map((n) => (
        <div key={n} className="flex-1">
          <div className={`h-1.5 rounded-full ${n <= step ? 'bg-brand' : 'bg-neutral-200'}`} />
          <div className={`text-[10px] font-bold mt-1.5 ${n === step ? 'text-ink' : 'text-neutral-400'}`}>
            {n === 1 ? 'Compte' : n === 2 ? 'Documents' : 'Véhicule'}
          </div>
        </div>
      ))}
    </div>
  );
}

export default function CourierOnboarding() {
  const store = useStore();
  const { currentProfile, registerCourier } = store;

  const [step, setStep] = useState<2 | 3>(2);
  const [docs, setDocs] = useState<Record<DocKey, string>>({
    photo: '',
    'cnie-recto': '',
    'cnie-verso': '',
    vehicule: '',
  });
  const [city, setCity] = useState('Abidjan');
  const [zone, setZone] = useState('');
  const [plate, setPlate] = useState('');
  const [brand, setBrand] = useState('');
  const [color, setColor] = useState('Noir');
  const [licence, setLicence] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [warning, setWarning] = useState('');

  const docsReady = Boolean(docs.photo && docs['cnie-recto'] && docs['cnie-verso']);

  const pick = async (key: DocKey, file: File | null) => {
    if (!file) return;
    setError('');
    try {
      const dataUrl = await readFileAsDataUrl(file);
      setDocs((d) => ({ ...d, [key]: dataUrl }));
    } catch {
      setError('Impossible de lire cette image : choisis une autre photo.');
    }
  };

  const submitDossier = async () => {
    if (busy || !currentProfile) return;
    if (!docsReady) { setError('Photo, CNIE recto et CNIE verso sont obligatoires.'); return; }
    if (!plate.trim() || plate.trim().length < 4) { setError('Entre l’immatriculation de ta moto (ex. AA-347-CI-01).'); return; }
    if (!zone.trim()) { setError('Indique ton quartier d’activité.'); return; }
    setError('');
    setBusy(true);
    try {
      const photoUrl = (await uploadCourierDocument(docs.photo, 'photo')) ?? docs.photo;
      const idCardUrl = (await uploadCourierDocument(docs['cnie-recto'], 'cnie-recto')) ?? docs['cnie-recto'];
      const idCardBackUrl = (await uploadCourierDocument(docs['cnie-verso'], 'cnie-verso')) ?? docs['cnie-verso'];
      const vehiclePhotoUrl = docs.vehicule
        ? (await uploadCourierDocument(docs.vehicule, 'vehicule')) ?? docs.vehicule
        : null;

      const res = (await registerCourier({
        name: currentProfile.name,
        phone: currentProfile.phone,
        plate: plate.trim().toUpperCase(),
        city,
        zone: zone.trim(),
        photoUrl,
        idCardUrl,
        idCardBackUrl,
      })) as { status?: string; message?: string; warning?: string | null };

      if (res?.status === 'error') {
        setError(res.message ?? 'Le dossier n’a pas pu être enregistré. Vérifie ta connexion puis réessaie.');
        return;
      }

      // Champs du véhicule : colonnes ajoutées à la table couriers. Un échec
      // ici n'annule pas le dossier : le livreur peut les corriger plus tard.
      try {
        const sb = requireSupabase();
        await sb.from('couriers').update({
          licence_number: licence.trim() || null,
          vehicle_brand: brand.trim() || null,
          vehicle_color: color || null,
          vehicle_photo_url: vehiclePhotoUrl,
        }).eq('id', currentProfile.id);
      } catch { /* dossier déjà enregistré */ }

      if (res?.status === "warning" && res.message) setWarning(res.message);
      setDone(true);
      void store.refreshData();
    } catch {
      setError('Problème de connexion : le dossier n’a pas été envoyé. Vérifie ton internet puis réessaie.');
    } finally {
      setBusy(false);
    }
  };

  const card = 'bg-white border border-neutral-200/90 rounded-3xl p-4';
  const inputCls = 'w-full border border-neutral-200/90 bg-canvas rounded-2xl px-3.5 py-3 text-sm font-semibold text-ink outline-none focus:border-brand focus:bg-white';

  if (done) {
    return (
      <div className="max-w-md mx-auto">
        <Progress step={3} />
        <div className="bg-white border border-neutral-200/90 rounded-3xl p-6 text-center">
          <CheckCircle2 className="w-14 h-14 mx-auto text-emerald-600" />
          <h2 className="font-display text-ink font-extrabold text-xl mt-3">Inscription prise en compte</h2>
          <p className="text-sm text-neutral-600 mt-2 leading-relaxed">
            Merci {currentProfile?.name?.split(' ')[0] ?? ''}. Ton dossier part au contrôle automatique :
            photo, pièce d’identité et véhicule sont vérifiés, l’administration tranche en cas de doute.
            Aucun paiement ne t’est demandé avant la validation.
          </p>
          <div className="mt-4 bg-peach border border-peach-border rounded-2xl p-3 text-left">
            <p className="text-xs font-bold text-ink">Étape suivante</p>
            <p className="text-xs text-neutral-600 mt-1 leading-relaxed">
              Dès que le badge « identité vérifiée » apparaît, active ton abonnement de 2 000 F / mois
              (MTN Money ou Wave) et passe en ligne pour recevoir les courses de {city}.
            </p>
          </div>
          {warning && <p className="text-xs font-semibold text-amber-700 mt-3">{warning}</p>}
          <button
            onClick={() => void store.refreshData()}
            className="w-full mt-5 bg-brand hover:bg-brand-dark text-white font-bold py-3.5 rounded-full text-sm transition"
          >
            Ouvrir mon espace livreur
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-md mx-auto">
      <Progress step={step} />

      <div className="flex items-center gap-2 mb-3">
        <ShieldCheck className="w-5 h-5 text-brand" />
        <div>
          <p className="font-display text-ink font-extrabold text-lg leading-tight">
            Étape {step} sur 3 · {step === 2 ? 'Documents' : 'Véhicule'}
          </p>
          <p className="text-[11px] text-neutral-500 font-semibold">
            {step === 2 ? 'Contrôle automatique, comme une vérification d’identité' : 'Ta moto et ton quartier d’activité'}
          </p>
        </div>
      </div>

      {step === 2 && (
        <div className="flex flex-col gap-3">
          {(Object.keys(DOC_LABELS) as Array<Exclude<DocKey, 'vehicule'>>).map((key) => {
            const filled = Boolean(docs[key]);
            return (
              <label key={key} className={card}>
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-extrabold text-ink">{DOC_LABELS[key].title}</p>
                    <p className="text-[11px] text-neutral-500 mt-0.5">{DOC_LABELS[key].hint}</p>
                  </div>
                  {filled ? (
                    <span className="text-[11px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded-full shrink-0">
                      Jointe
                    </span>
                  ) : (
                    <span className="text-[11px] font-bold text-neutral-500 bg-canvas border border-neutral-200 px-2.5 py-1 rounded-full shrink-0">
                      Joindre
                    </span>
                  )}
                </div>
                {filled && (
                  <img src={docs[key]} alt="" className="mt-3 w-20 h-20 object-cover rounded-2xl border border-neutral-200" />
                )}
                <input
                  type="file"
                  accept="image/*"
                  capture="environment"
                  className="hidden"
                  onChange={(e) => void pick(key, e.target.files?.[0] ?? null)}
                />
              </label>
            );
          })}
          <p className="text-[11px] text-neutral-500 leading-relaxed px-1">
            Tes documents partent dans un espace privé : ni les clients ni les autres livreurs ne peuvent les voir.
          </p>
          {error && <p className="text-sm font-semibold text-red-600">{error}</p>}
          <button
            onClick={() => { if (!docsReady) { setError('Photo, CNIE recto et CNIE verso sont obligatoires.'); return; } setError(''); setStep(3); }}
            className="w-full bg-brand hover:bg-brand-dark text-white font-bold p-1.5 pr-5 rounded-full text-base transition shadow-lg flex items-center justify-between gap-2"
          >
            <span className="w-10 h-10 rounded-full bg-white text-brand flex items-center justify-center shrink-0">
              <FileText className="w-5 h-5" />
            </span>
            <span className="font-display font-extrabold">Continuer · mon véhicule</span>
            <ArrowRight className="w-5 h-5 shrink-0" />
          </button>
        </div>
      )}

      {step === 3 && (
        <div className="flex flex-col gap-3">
          <div className={card}>
            <p className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Ville</p>
            <select value={city} onChange={(e) => setCity(e.target.value)} className={`${inputCls} mt-1.5`}>
              {CITIES.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
            </select>

            <p className="text-xs font-bold text-neutral-500 uppercase tracking-wide mt-4">Quartier d’activité</p>
            <input
              value={zone}
              maxLength={80}
              onChange={(e) => setZone(e.target.value)}
              placeholder="Ex. Cocody Angré"
              className={`${inputCls} mt-1.5`}
            />

            <p className="text-xs font-bold text-neutral-500 uppercase tracking-wide mt-4">Immatriculation</p>
            <input
              value={plate}
              maxLength={20}
              onChange={(e) => setPlate(e.target.value)}
              placeholder="AA-347-CI-01"
              className={`${inputCls} mt-1.5 uppercase`}
            />

            <div className="grid grid-cols-2 gap-2 mt-4">
              <div>
                <p className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Marque</p>
                <input
                  value={brand}
                  maxLength={40}
                  onChange={(e) => setBrand(e.target.value)}
                  placeholder="Bajaj, KTM…"
                  className={`${inputCls} mt-1.5`}
                />
              </div>
              <div>
                <p className="text-xs font-bold text-neutral-500 uppercase tracking-wide">Permis (optionnel)</p>
                <input
                  value={licence}
                  maxLength={30}
                  onChange={(e) => setLicence(e.target.value)}
                  placeholder="Numéro"
                  className={`${inputCls} mt-1.5`}
                />
              </div>
            </div>

            <p className="text-xs font-bold text-neutral-500 uppercase tracking-wide mt-4">Couleur</p>
            <div className="flex flex-wrap gap-1.5 mt-1.5">
              {COULEURS.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setColor(c)}
                  className={`px-3 py-1.5 rounded-full text-xs font-bold border transition ${
                    color === c ? 'bg-ink text-white border-ink' : 'bg-white text-neutral-600 border-neutral-200'
                  }`}
                >
                  {c}
                </button>
              ))}
            </div>
          </div>

          <label className={card}>
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-sm font-extrabold text-ink">Photo de la moto</p>
                <p className="text-[11px] text-neutral-500 mt-0.5">Recommandée : plaque et moto visibles</p>
              </div>
              <span className="text-[11px] font-bold text-neutral-500 bg-canvas border border-neutral-200 px-2.5 py-1 rounded-full shrink-0">
                {docs.vehicule ? 'Jointe' : 'Joindre'}
              </span>
            </div>
            {docs.vehicule && (
              <img src={docs.vehicule} alt="" className="mt-3 w-24 h-20 object-cover rounded-2xl border border-neutral-200" />
            )}
            <input
              type="file"
              accept="image/*"
              capture="environment"
              className="hidden"
              onChange={(e) => void pick('vehicule', e.target.files?.[0] ?? null)}
            />
          </label>

          {error && <p className="text-sm font-semibold text-red-600">{error}</p>}

          <div className="flex gap-2">
            <button
              onClick={() => { setError(''); setStep(2); }}
              disabled={busy}
              className="w-12 h-12 rounded-full bg-white border border-neutral-200 text-ink flex items-center justify-center shrink-0 disabled:opacity-50"
              aria-label="Retour aux documents"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <button
              onClick={() => void submitDossier()}
              disabled={busy}
              className="flex-1 bg-brand hover:bg-brand-dark disabled:bg-neutral-300 text-white font-bold p-1.5 pr-5 rounded-full text-base transition shadow-lg flex items-center justify-between gap-2"
            >
              <span className="w-10 h-10 rounded-full bg-white text-brand flex items-center justify-center shrink-0">
                <Bike className="w-5 h-5" />
              </span>
              <span className="font-display font-extrabold">{busy ? 'Envoi…' : 'Envoyer mon dossier'}</span>
              <ArrowRight className="w-5 h-5 shrink-0" />
            </button>
          </div>
          <p className="text-[11px] text-neutral-500 leading-relaxed px-1">
            <Camera className="w-3.5 h-3.5 inline mr-1" />
            Le contrôle est automatique à l’envoi. Ton dossier n’est jamais partagé avec les clients.
          </p>
        </div>
      )}
    </div>
  );
}
