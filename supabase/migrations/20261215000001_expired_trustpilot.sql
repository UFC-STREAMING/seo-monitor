-- Trustpilot des domaines expirés (Leo 15/12/2026) : un expiré qui a une fiche Trustpilot (note >= 3) remonte
-- dans /expires, onglet « Trustpilot ». Rempli par push_trustpilot_expires.py (Hetzner) : sitemap Trustpilot
-- (gratuit) × listes brutes de Dana, puis note + nombre d'avis via DataForSEO (treg).
-- Colonnes à part : un domaine médical / sport garde sa catégorie et gagne juste l'info Trustpilot.
alter table expired_domains add column if not exists trustpilot_rating numeric;
alter table expired_domains add column if not exists trustpilot_reviews integer;
alter table expired_domains add column if not exists trustpilot_slug text;          -- nom exact sur Trustpilot (www. ou non)
alter table expired_domains add column if not exists trustpilot_name text;          -- nom de la société sur Trustpilot
alter table expired_domains add column if not exists trustpilot_checked_at timestamptz;
create index if not exists expired_domains_trustpilot_idx on expired_domains (trustpilot_reviews) where trustpilot_reviews is not null;
