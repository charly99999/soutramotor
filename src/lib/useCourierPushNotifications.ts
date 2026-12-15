import { useEffect } from 'react';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { useStore } from '../store';
import { supabase } from './supabase';

type SoutraPushPlugin = {
  requestPermission(): Promise<{ granted: boolean }>;
  getToken(): Promise<{ token: string }>;
};

const SoutraPush = registerPlugin<SoutraPushPlugin>('SoutraPush');

/**
 * Enregistre automatiquement le jeton FCM du livreur connecté.
 * Le jeton est récupéré auprès du SDK Firebase natif, jamais fabriqué côté web.
 */
export function useCourierPushNotifications() {
  const { currentProfile } = useStore();

  useEffect(() => {
    const client = supabase;
    if (
      !currentProfile ||
      currentProfile.role !== 'courier' ||
      !Capacitor.isNativePlatform() ||
      Capacitor.getPlatform() !== 'android' ||
      !client
    ) return;

    let cancelled = false;
    const register = async () => {
      try {
        const permission = await SoutraPush.requestPermission();
        if (!permission.granted || cancelled) return;

        const { token } = await SoutraPush.getToken();
        if (!token || cancelled) return;

        const { data: authData, error: authError } = await client.auth.getSession();
        if (authError) throw authError;
        const userId = authData.session?.user.id;
        if (!userId || userId !== currentProfile.id || cancelled) return;

        const { error } = await client
          .from('device_push_tokens')
          .upsert({
            user_id: userId,
            token,
            platform: 'android',
            updated_at: new Date().toISOString(),
          }, { onConflict: 'token' });
        if (error) throw error;
      } catch (error) {
        // Ne jamais afficher ni journaliser le jeton FCM.
        console.warn('[SOUTRAMOTOR] Enregistrement des notifications impossible:', error instanceof Error ? error.message : 'erreur inconnue');
      }
    };

    void register();
    return () => { cancelled = true; };
  }, [currentProfile?.id, currentProfile?.role]);
}
