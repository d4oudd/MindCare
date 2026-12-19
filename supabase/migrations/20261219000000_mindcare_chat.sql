-- MindCare: persistent conversations + messages, with Row Level Security.
--
-- Security model
--   * Browsers (anon / authenticated roles) may only READ and DELETE their own rows.
--   * Nobody can INSERT / UPDATE from the browser: only the `chat` Edge Function writes (secret key),
--     after verifying the caller's JWT. This stops users from forging "assistant" messages in their own
--     history to steer the model, and from bypassing the server-side rate limit.
--   * Anonymous sign-in users have the `authenticated` role, so the same policies protect them.

create table if not exists public.conversations (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users(id) on delete cascade,
  title        text not null default '' check (char_length(title) <= 120),
  lang         text check (lang in ('fr', 'ar', 'en', 'dr')),
  summary      text not null default '' check (char_length(summary) <= 4000),  -- rolling long-term memory
  summary_upto bigint not null default 0,                                       -- last message id folded into summary
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create table if not exists public.messages (
  id              bigint generated always as identity primary key,
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  user_id         uuid not null references auth.users(id) on delete cascade,
  role            text not null check (role in ('user', 'assistant')),
  content         text not null check (char_length(content) between 1 and 8000),
  created_at      timestamptz not null default now()
);

create index if not exists conversations_user_updated_idx on public.conversations (user_id, updated_at desc);
create index if not exists messages_conversation_idx      on public.messages (conversation_id, id);
create index if not exists messages_user_created_idx      on public.messages (user_id, created_at desc);

alter table public.conversations enable row level security;
alter table public.messages      enable row level security;

-- Least privilege: no access at all for the unauthenticated `anon` role; read/delete only for signed-in users.
revoke all on public.conversations from anon, authenticated;
revoke all on public.messages      from anon, authenticated;
grant select, delete on public.conversations to authenticated;
grant select, delete on public.messages      to authenticated;
grant usage, select on sequence public.messages_id_seq to authenticated;  -- harmless; keeps identity usable if you later allow inserts

drop policy if exists conversations_select_own on public.conversations;
drop policy if exists conversations_delete_own on public.conversations;
drop policy if exists messages_select_own      on public.messages;
drop policy if exists messages_delete_own      on public.messages;

create policy conversations_select_own on public.conversations
  for select to authenticated using ((select auth.uid()) = user_id);
create policy conversations_delete_own on public.conversations
  for delete to authenticated using ((select auth.uid()) = user_id);

create policy messages_select_own on public.messages
  for select to authenticated using ((select auth.uid()) = user_id);
create policy messages_delete_own on public.messages
  for delete to authenticated using ((select auth.uid()) = user_id);
