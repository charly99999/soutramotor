-- Entretien automatique des images restees en base (2026-12-26)
-- Deplace les pieces livreur et les preuves de livraison stockees en base
-- (data URL) vers l'espace prive "courier-docs", puis les remplace par un
-- lien signe. La fonction serveur "migrate-courier-docs" est appelee toutes
-- les 15 minutes avec la cle d'entretien docs_migrate_key. Idempotent.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'soutramotor-migrate-docs') THEN
    PERFORM cron.schedule(
      'soutramotor-migrate-docs',
      '*/15 * * * *',
      $cmd$
        SELECT net.http_post(
          url := 'https://qvnhtxsyyjlzgujxhwap.supabase.co/functions/v1/migrate-courier-docs',
          body := '{}'::jsonb,
          params := '{}'::jsonb,
          headers := jsonb_build_object(
            'Content-Type', 'application/json',
            'x-migrate-key', (SELECT value FROM public.app_settings WHERE key = 'docs_migrate_key')
          ),
          timeout_milliseconds := 30000
        );
      $cmd$
    );
  END IF;
END $$;
