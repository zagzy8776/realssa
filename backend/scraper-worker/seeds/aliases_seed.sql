-- Part 2: high-value per-source aliases. Exact normalized alias hits are what
-- let "Man Utd" resolve to Manchester United before the fuzzy matcher runs.
-- Extend in the review queue (team_aliases where needs_review = true).

INSERT INTO team_aliases (team_id, source, alias, alias_norm)
SELECT t.id, v.source, v.alias, v.alias_norm
FROM (VALUES
  ('manchester-united','sofascore','Man Utd','man utd'),
  ('manchester-united','fotmob','Man Utd','man utd'),
  ('manchester-united','espn','Manchester United FC','manchester united'),
  ('manchester-city','sofascore','Man City','man city'),
  ('manchester-city','fotmob','Man City','man city'),
  ('tottenham-hotspur','sofascore','Tottenham','tottenham'),
  ('tottenham-hotspur','fotmob','Spurs','spurs'),
  ('wolverhampton-wanderers','sofascore','Wolves','wolves'),
  ('brighton-hove-albion','sofascore','Brighton','brighton'),
  ('paris-saint-germain','sofascore','PSG','psg'),
  ('paris-saint-germain','fotmob','PSG','psg'),
  ('inter-milan','sofascore','Internazionale','internazionale'),
  ('atletico-madrid','sofascore','Atletico de Madrid','atletico de madrid'),
  ('bayern-munich','sofascore','Bayern München','bayern munchen'),
  ('borussia-dortmund','sofascore','Dortmund','dortmund'),
  ('al-ahly','sofascore','Al Ahly SC','al ahly sc'),
  ('mamelodi-sundowns','sofascore','Sundowns','sundowns'),
  ('kaizer-chiefs','sofascore','Kaizer Chiefs FC','kaizer chiefs')
) AS v(team_slug, source, alias, alias_norm)
JOIN teams t ON t.slug = v.team_slug
ON CONFLICT (source, alias_norm) DO NOTHING;
