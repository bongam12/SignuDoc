-- One-time sign-in links made through the integration API
-- (src/app/api/integrations/login-links). The other app has already signed
-- the person in, so it asks for a link that signs them in here too, without
-- a SignuDoc password.
--
-- Only a SHA-256 hash of the link's token is kept. A link lasts 60 seconds
-- and works once: used_at is set by the same statement that accepts it.

create table if not exists public.integration_login_links (
  token_hash text primary key,
  user_id text not null references public."user"(id) on delete cascade,
  -- Where the person goes once signed in: a path on this site.
  next_path text not null,
  -- Which app asked for the link, as it named itself ("TMA HQ").
  source text,
  created_at bigint not null,
  expires_at bigint not null,
  used_at bigint
);

-- For clearing out links that have ended.
create index if not exists integration_login_links_expires_at_idx
  on public.integration_login_links (expires_at);
