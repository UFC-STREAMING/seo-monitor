-- Regfree : registrar choisi à la main par Leo (07/12/2026). NULL = règle auto (nutra Europe/US = Dynadot ; betting et hors Europe = le moins cher).
-- Registrar choisi à la main = le sniper n'achète QUE chez lui (pas de secours), cf. feedback « jamais changer de registrar sans accord ».
alter table expired_listings add column if not exists registrar text;
