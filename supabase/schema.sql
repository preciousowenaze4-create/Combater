-- AssetVault Storage: Supabase Postgres Schema for user_files
-- Run this script in your Supabase Dashboard -> SQL Editor

create extension if not exists pgcrypto;

create table if not exists public.user_files (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  file_name text not null,
  folder_path text not null default '',
  storage_key text not null,
  mime_type text not null default 'application/octet-stream',
  size_bytes bigint not null default 0 check (size_bytes >= 0 and size_bytes <= 6442450944),
  is_folder boolean not null default false,
  public_url text not null default '',
  storage_backend text not null default 'disk' check (storage_backend in ('disk', 's3')),
  created_at timestamptz not null default now()
);

-- Fast lookups per user and directory
create index if not exists idx_user_files_owner_folder
  on public.user_files (user_id, folder_path, is_folder desc, created_at desc);

create index if not exists idx_user_files_storage_key
  on public.user_files (storage_key);

-- Enforce strict user isolation via Row Level Security (RLS)
alter table public.user_files enable row level security;

drop policy if exists "Users can view their own files" on public.user_files;
create policy "Users can view their own files"
  on public.user_files
  for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "Users can insert their own files" on public.user_files;
create policy "Users can insert their own files"
  on public.user_files
  for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "Users can update their own files" on public.user_files;
create policy "Users can update their own files"
  on public.user_files
  for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "Users can delete their own files" on public.user_files;
create policy "Users can delete their own files"
  on public.user_files
  for delete
  to authenticated
  using (auth.uid() = user_id);
