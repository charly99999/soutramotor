import React from 'react';
import ReactDOM from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App';
import './index.css';
import './styles/premium2026.css';

// Service worker PWA : mises à jour automatiques de la coquille de l'app
// (les données, elles, viennent de Supabase en temps réel).
registerSW({ immediate: true });

/**
 * Filet de sécurité (audit C4) : si un écran plante, on affiche un message
 * honnête avec un bouton pour recharger, au lieu d'un écran blanc.
 */
class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.error('[SOUTRAMOTOR] écran en erreur:', error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div style={{
        minHeight: '100vh', display: 'flex', flexDirection: 'column',
        alignItems: 'center', justifyContent: 'center', gap: 12,
        padding: 24, textAlign: 'center', fontFamily: 'system-ui, sans-serif',
        background: '#0a0a0a', color: '#fff',
      }}>
        <div style={{ fontSize: 40 }}>🐘</div>
        <h1 style={{ fontSize: 20, fontWeight: 900, margin: 0 }}>
          Un écran a rencontré un problème
        </h1>
        <p style={{ color: '#a3a3a3', fontSize: 14, maxWidth: 340, lineHeight: 1.5, margin: 0 }}>
          Tes données sont en sécurité sur le serveur. Recharge l’application :
          si le problème continue, contacte le support SOUTRAMOTOR sur WhatsApp.
        </p>
        <button
          onClick={() => window.location.reload()}
          style={{
            background: '#FF7A1A', color: '#fff', fontWeight: 900,
            border: 'none', borderRadius: 16, padding: '14px 28px',
            fontSize: 15, cursor: 'pointer',
          }}
        >
          Recharger l’application
        </button>
      </div>
    );
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
