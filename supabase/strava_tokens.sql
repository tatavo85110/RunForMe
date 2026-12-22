-- Jetons Strava : lus et écrits uniquement par la fonction serveur (aucun accès depuis le navigateur)
create table if not exists public.strava_tokens (
  user_id uuid primary key references auth.users(id) on delete cascade,
  athlete_id bigint,
  athlete_name text,
  access_token text not null,
  refresh_token text not null,
  expires_at bigint not null,
  updated_at timestamptz default now()
);
alter table public.strava_tokens enable row level security;
revoke all on public.strava_tokens from anon, authenticated;
