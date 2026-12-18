-- 18/12/2026 (Leo) : visites des EMD mesurées par Umami (stats.lbs-control.ovh), agrégées chaque heure
-- par /opt/umami/umami_to_seo.py sur Contabo. Remplace Clarity pour les visites.
alter table public.tracking_daily drop constraint tracking_daily_source_check;
alter table public.tracking_daily add constraint tracking_daily_source_check
  check (source in ('bing', 'clarity', 'everflow', 'umami'));
