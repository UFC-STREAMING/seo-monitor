-- 25/11/2026 : date de publication de la fiche (nutra-factory content_queue.completed_at)
-- pour prioriser l'inspection et alerter quand une fiche publiée depuis > 5 j n'est pas indexée.
alter table public.url_inspections add column if not exists published_at timestamptz;
create index if not exists url_inspections_published_at_idx on public.url_inspections (published_at) where published_at is not null;

-- Nouveau type d'alerte « fiche publiée depuis > 5 j non indexée ».
alter table public.alerts drop constraint if exists alerts_alert_type_check;
alter table public.alerts add constraint alerts_alert_type_check
  check (alert_type = any (array['deindex','position_drop','site_down','link_broken','fiche_not_indexed']));
