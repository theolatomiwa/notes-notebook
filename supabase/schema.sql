-- Notes: one row per note, plus one row of preferences (folder list) per person.
-- Same Supabase project as Tasks, so the same accounts work in both apps.
-- Run once in Supabase → SQL Editor.

create table if not exists public.notes (
  id         uuid primary key,
  user_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title      text not null default '',
  content    text not null default '',
  folder     text not null default '',
  tags       text[] not null default '{}',
  color      text not null default 'yellow',
  pinned     boolean not null default false,
  position   double precision not null default 0,   -- "My order" (drag to arrange)
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists notes_user_updated_idx on public.notes (user_id, updated_at desc);

create table if not exists public.note_prefs (
  user_id    uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  folders    jsonb not null default '[]',
  updated_at timestamptz not null default now()
);

-- Row Level Security: each person can only ever see and change their own rows.
alter table public.notes      enable row level security;
alter table public.note_prefs enable row level security;

revoke all on public.notes      from anon;
revoke all on public.note_prefs from anon;
grant select, insert, update, delete on public.notes      to authenticated;
grant select, insert, update         on public.note_prefs to authenticated;

drop policy if exists "Read own notes"   on public.notes;
drop policy if exists "Create own notes" on public.notes;
drop policy if exists "Update own notes" on public.notes;
drop policy if exists "Delete own notes" on public.notes;
create policy "Read own notes"   on public.notes for select using (auth.uid() = user_id);
create policy "Create own notes" on public.notes for insert with check (auth.uid() = user_id);
create policy "Update own notes" on public.notes for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "Delete own notes" on public.notes for delete using (auth.uid() = user_id);

drop policy if exists "Read own note prefs"   on public.note_prefs;
drop policy if exists "Create own note prefs" on public.note_prefs;
drop policy if exists "Update own note prefs" on public.note_prefs;
create policy "Read own note prefs"   on public.note_prefs for select using (auth.uid() = user_id);
create policy "Create own note prefs" on public.note_prefs for insert with check (auth.uid() = user_id);
create policy "Update own note prefs" on public.note_prefs for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
