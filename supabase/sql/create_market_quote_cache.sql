-- Last valid market quotes retained for periods when a provider has no live feed.
create table if not exists public.market_quote_cache (
  quote_key text primary key,
  value numeric not null check (value > 0),
  change_percent numeric not null,
  captured_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.market_quote_cache enable row level security;

revoke all on table public.market_quote_cache from anon, authenticated;
