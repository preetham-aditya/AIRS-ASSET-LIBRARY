-- AIRS standalone asset registry. Apply once to a DEVELOPMENT Supabase database.
-- This does not alter AIRS curriculum/auth tables or publish any model.
begin;

create schema if not exists airs_asset_library;
create schema if not exists airs_asset_private;
revoke all on schema airs_asset_library, airs_asset_private from public, anon;
grant usage on schema airs_asset_library to authenticated, service_role;
grant usage on schema airs_asset_private to authenticated, anon, service_role;
alter default privileges in schema airs_asset_library revoke execute on functions from public;
alter default privileges in schema airs_asset_private revoke execute on functions from public;

-- Only the database owner/service can assign membership. Users cannot promote themselves.
create table airs_asset_private.memberships (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null check (role in ('teacher', 'admin')),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
alter table airs_asset_private.memberships enable row level security;
revoke all on airs_asset_private.memberships from public, anon, authenticated;
grant select, insert, update, delete on airs_asset_private.memberships to service_role;

create function airs_asset_private.is_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from airs_asset_private.memberships
    where user_id = (select auth.uid()) and active and role = 'admin');
$$;
create function airs_asset_private.is_member() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from airs_asset_private.memberships
    where user_id = (select auth.uid()) and active);
$$;

create table airs_asset_library.assets (
  asset_id text primary key check (asset_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$'),
  title text not null check (length(trim(title)) > 0),
  description text not null default '',
  tags text[] not null default '{}',
  concepts text[] not null default '{}',
  educational_limitations text not null default '',
  selected_version_id uuid,
  current_source_id uuid,
  publication_status text not null default 'draft'
    check (publication_status in ('draft', 'published', 'withdrawn')),
  search_document tsvector generated always as
    (to_tsvector('simple', title || ' ' || description)) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Provenance is an immutable snapshot. Correct it by adding a new source record;
-- selecting it requires a new license review, so old approvals cannot migrate.
create table airs_asset_library.asset_sources (
  id uuid primary key default gen_random_uuid(),
  asset_id text not null references airs_asset_library.assets(asset_id),
  source_sha256 text not null check (source_sha256 ~ '^[0-9a-f]{64}$'),
  source_url text,
  creator text,
  license_code text,
  license_url text,
  attribution text,
  commercial_use_allowed boolean not null default false,
  evidence jsonb not null default '{}' check (jsonb_typeof(evidence) = 'object'),
  withdrawn boolean not null default false,
  created_at timestamptz not null default now(),
  unique(asset_id, id),
  unique(asset_id, source_sha256)
);

-- File identity is immutable. A different byte stream is always a new version.
create table airs_asset_library.asset_versions (
  id uuid primary key default gen_random_uuid(),
  asset_id text not null references airs_asset_library.assets(asset_id),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint not null check (bytes > 0),
  variant text not null check (variant ~ '^[A-Za-z0-9_-]{1,64}$'),
  requires_baseline boolean not null,
  storage_bucket text not null default 'airs-models' check (storage_bucket = 'airs-models'),
  storage_path text not null,
  original_filename text not null,
  technical_metadata jsonb not null default '{}' check (jsonb_typeof(technical_metadata) = 'object'),
  disposition text not null default 'candidate' check (disposition in ('candidate', 'rejected', 'archived')),
  created_at timestamptz not null default now(),
  unique(asset_id, id),
  unique(asset_id, sha256),
  unique(id, sha256, bytes),
  unique(id, sha256),
  unique(storage_bucket, storage_path),
  check (storage_path = asset_id || '/' || sha256 || '/model.glb'),
  check (variant <> 'raw' or not requires_baseline),
  check (variant = 'raw' or requires_baseline)
);
alter table airs_asset_library.assets add constraint selected_version_belongs_to_asset
  foreign key(asset_id, selected_version_id) references airs_asset_library.asset_versions(asset_id, id);
alter table airs_asset_library.assets add constraint selected_source_belongs_to_asset
  foreign key(asset_id, current_source_id) references airs_asset_library.asset_sources(asset_id, id);

-- Only the trusted uploader writes receipts after downloading and hashing bytes.
-- Importing local booleans does not create receipts or review approvals.
create table airs_asset_library.storage_receipts (
  version_id uuid primary key,
  sha256 text not null,
  bytes bigint not null,
  verified_at timestamptz not null default now(),
  foreign key(version_id, sha256, bytes)
    references airs_asset_library.asset_versions(id, sha256, bytes)
);

-- Append-only decisions. Latest insertion wins, including failures/revocations.
-- Supplied timestamps cannot reorder decisions. Every decision is hash-bound.
create table airs_asset_library.version_reviews (
  id bigint generated always as identity primary key,
  asset_id text not null,
  version_id uuid not null,
  sha256 text not null,
  kind text not null check (kind in ('technical', 'visual', 'baseline', 'scientific', 'license', 'performance')),
  verdict text not null check (verdict in ('pass', 'fail', 'pending')),
  reviewer_id uuid not null default auth.uid(),
  reviewer_name text not null check (length(trim(reviewer_name)) > 0),
  notes text not null default '',
  evidence jsonb not null check (jsonb_typeof(evidence) = 'object'),
  source_id uuid,
  baseline_version_id uuid,
  baseline_sha256 text,
  valid_until timestamptz,
  recorded_at timestamptz not null default clock_timestamp(),
  foreign key(asset_id, version_id) references airs_asset_library.asset_versions(asset_id, id),
  foreign key(version_id, sha256) references airs_asset_library.asset_versions(id, sha256),
  foreign key(asset_id, source_id) references airs_asset_library.asset_sources(asset_id, id),
  foreign key(asset_id, baseline_version_id) references airs_asset_library.asset_versions(asset_id, id),
  foreign key(baseline_version_id, baseline_sha256) references airs_asset_library.asset_versions(id, sha256),
  check (baseline_version_id is null or baseline_version_id <> version_id),
  check (kind <> 'license' or source_id is not null),
  check (kind <> 'baseline' or verdict <> 'pass' or
    (baseline_version_id is not null and baseline_sha256 is not null and evidence @> '{"compared":true}')),
  check (verdict <> 'pass' or kind <> 'technical' or coalesce(
    evidence @> '{"errors":0,"warnings":0,"truncated":false}'
    and evidence->>'validated_sha256' = sha256
    and evidence->>'report_sha256' ~ '^[0-9a-f]{64}$'
    and length(evidence->>'validator_version') > 0, false)),
  check (verdict <> 'pass' or kind <> 'visual' or evidence @> '{"rendered":true}'),
  check (verdict <> 'pass' or kind <> 'scientific' or length(trim(notes)) > 0),
  check (verdict <> 'pass' or kind <> 'performance' or coalesce(
    length(trim(evidence->>'device_profile')) > 0, false))
);

create table airs_asset_library.topic_segments (
  segment_id text primary key,
  airs_segment_id text unique,
  title text not null check (length(trim(title)) > 0),
  curriculum text,
  grade text,
  subject text,
  chapter text,
  keywords text[] not null default '{}',
  review_status text not null default 'pending' check (review_status in ('pending','approved','rejected')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  check (review_status <> 'approved' or
    (nullif(trim(airs_segment_id), '') is not null and reviewed_by is not null and reviewed_at is not null))
);
create table airs_asset_library.asset_segment_mappings (
  asset_id text not null references airs_asset_library.assets(asset_id),
  segment_id text not null references airs_asset_library.topic_segments(segment_id),
  relevance text not null check (relevance in ('primary','supporting')),
  rationale text not null,
  review_status text not null default 'pending' check (review_status in ('pending','approved','rejected')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  primary key(asset_id, segment_id),
  check (review_status <> 'approved' or
    (reviewed_by is not null and reviewed_at is not null and length(trim(rationale)) > 0))
);

create index assets_search_idx on airs_asset_library.assets using gin(search_document);
create index assets_tags_idx on airs_asset_library.assets using gin(tags);
create index versions_asset_idx on airs_asset_library.asset_versions(asset_id);
create index sources_asset_idx on airs_asset_library.asset_sources(asset_id);
create index reviews_latest_idx on airs_asset_library.version_reviews(version_id, kind, id desc);
create index reviews_license_idx on airs_asset_library.version_reviews(version_id, source_id, id desc) where kind = 'license';
create index mappings_segment_idx on airs_asset_library.asset_segment_mappings(segment_id, review_status, relevance);
create index segments_curriculum_idx on airs_asset_library.topic_segments(curriculum, subject, grade);

create function airs_asset_private.latest_pass(p_version uuid, p_kind text, p_source uuid default null)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select verdict = 'pass' and (valid_until is null or valid_until > now())
    from airs_asset_library.version_reviews
    where version_id = p_version and kind = p_kind
      and (p_kind <> 'license' or source_id = p_source)
    order by id desc limit 1), false);
$$;

create function airs_asset_private.baseline_pass(p_version uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select r.verdict = 'pass' and (r.valid_until is null or r.valid_until > now())
      and b.disposition = 'candidate'
      and airs_asset_private.latest_pass(b.id, 'visual')
    from airs_asset_library.version_reviews r
    left join airs_asset_library.asset_versions b on b.id = r.baseline_version_id
    where r.version_id = p_version and r.kind = 'baseline'
    order by r.id desc limit 1), false);
$$;

create function airs_asset_private.version_ready(p_asset text, p_version uuid, p_source uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from airs_asset_library.asset_versions v
    join airs_asset_library.asset_sources s on s.id = p_source and s.asset_id = p_asset
    join airs_asset_library.storage_receipts sr on sr.version_id = v.id
    where v.id = p_version and v.asset_id = p_asset and v.disposition = 'candidate'
      and exists (select 1 from storage.objects o
        where o.bucket_id = v.storage_bucket and o.name = v.storage_path)
      and not s.withdrawn and s.commercial_use_allowed
      and coalesce(s.source_url ~ '^https://', false)
      and coalesce(s.license_url ~ '^https://', false)
      and nullif(trim(s.creator), '') is not null
      and nullif(trim(s.license_code), '') is not null
      and nullif(trim(s.attribution), '') is not null
      and airs_asset_private.latest_pass(v.id, 'technical')
      and airs_asset_private.latest_pass(v.id, 'visual')
      and airs_asset_private.latest_pass(v.id, 'scientific')
      and airs_asset_private.latest_pass(v.id, 'license', s.id)
      and airs_asset_private.latest_pass(v.id, 'performance')
      and (not v.requires_baseline or airs_asset_private.baseline_pass(v.id))
  );
$$;

create function airs_asset_private.asset_visible(p_asset text)
returns boolean language sql stable security definer set search_path = '' as $$
  select airs_asset_private.is_member() and exists (
    select 1 from airs_asset_library.assets a
    where a.asset_id = p_asset and a.publication_status = 'published'
      and airs_asset_private.version_ready(a.asset_id, a.selected_version_id, a.current_source_id));
$$;
create function airs_asset_private.version_visible(p_version uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from airs_asset_library.assets a
    where a.selected_version_id = p_version and airs_asset_private.asset_visible(a.asset_id));
$$;
create function airs_asset_private.source_visible(p_source uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from airs_asset_library.assets a
    where a.current_source_id = p_source and airs_asset_private.asset_visible(a.asset_id));
$$;
create function airs_asset_private.segment_visible(p_segment text)
returns boolean language sql stable security definer set search_path = '' as $$
  select airs_asset_private.is_member() and exists (
    select 1 from airs_asset_library.topic_segments
    where segment_id = p_segment and review_status = 'approved' and airs_segment_id is not null);
$$;

create function airs_asset_private.protect_immutable() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'AIRS evidence is append-only; withdraw or reject instead'; end if;
  if tg_table_name = 'version_reviews' then
    raise exception 'AIRS reviews are append-only; append a new verdict instead';
  elsif tg_table_name = 'asset_versions' and
    (to_jsonb(new) - 'disposition') is distinct from (to_jsonb(old) - 'disposition') then
    raise exception 'AIRS version identity is immutable; create a new version';
  elsif tg_table_name = 'asset_sources' and
    (to_jsonb(new) - 'withdrawn') is distinct from (to_jsonb(old) - 'withdrawn') then
    raise exception 'AIRS provenance is immutable; create a new source snapshot';
  end if;
  return new;
end;
$$;
create trigger immutable_versions before update or delete on airs_asset_library.asset_versions
  for each row execute function airs_asset_private.protect_immutable();
create trigger immutable_sources before update or delete on airs_asset_library.asset_sources
  for each row execute function airs_asset_private.protect_immutable();
create trigger immutable_reviews before update or delete on airs_asset_library.version_reviews
  for each row execute function airs_asset_private.protect_immutable();

create function airs_asset_private.check_publication() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.updated_at := now();
  if new.publication_status = 'published' and not
    airs_asset_private.version_ready(new.asset_id, new.selected_version_id, new.current_source_id) then
    raise exception 'AIRS publication blocked: current file, provenance and all reviews must be approved';
  end if;
  return new;
end;
$$;
create trigger gate_publication before insert or update on airs_asset_library.assets
  for each row execute function airs_asset_private.check_publication();

-- RLS: explicit central-library members; no anonymous reads or self-assignment.
alter table airs_asset_library.assets enable row level security;
alter table airs_asset_library.asset_sources enable row level security;
alter table airs_asset_library.asset_versions enable row level security;
alter table airs_asset_library.storage_receipts enable row level security;
alter table airs_asset_library.version_reviews enable row level security;
alter table airs_asset_library.topic_segments enable row level security;
alter table airs_asset_library.asset_segment_mappings enable row level security;

create policy assets_read on airs_asset_library.assets for select to authenticated
  using ((select airs_asset_private.is_admin()) or airs_asset_private.asset_visible(asset_id));
create policy assets_insert on airs_asset_library.assets for insert to authenticated
  with check ((select airs_asset_private.is_admin()));
create policy assets_update on airs_asset_library.assets for update to authenticated
  using ((select airs_asset_private.is_admin())) with check ((select airs_asset_private.is_admin()));
create policy sources_read on airs_asset_library.asset_sources for select to authenticated
  using ((select airs_asset_private.is_admin()) or airs_asset_private.source_visible(id));
create policy sources_insert on airs_asset_library.asset_sources for insert to authenticated
  with check ((select airs_asset_private.is_admin()));
create policy sources_update on airs_asset_library.asset_sources for update to authenticated
  using ((select airs_asset_private.is_admin())) with check ((select airs_asset_private.is_admin()));
create policy versions_read on airs_asset_library.asset_versions for select to authenticated
  using ((select airs_asset_private.is_admin()) or airs_asset_private.version_visible(id));
create policy versions_insert on airs_asset_library.asset_versions for insert to authenticated
  with check ((select airs_asset_private.is_admin()));
create policy versions_update on airs_asset_library.asset_versions for update to authenticated
  using ((select airs_asset_private.is_admin())) with check ((select airs_asset_private.is_admin()));
create policy receipts_read on airs_asset_library.storage_receipts for select to authenticated
  using ((select airs_asset_private.is_admin()));
create policy reviews_read on airs_asset_library.version_reviews for select to authenticated
  using ((select airs_asset_private.is_admin()));
create policy reviews_insert on airs_asset_library.version_reviews for insert to authenticated
  with check ((select airs_asset_private.is_admin()) and reviewer_id = (select auth.uid()));
create policy segments_read on airs_asset_library.topic_segments for select to authenticated
  using ((select airs_asset_private.is_admin()) or airs_asset_private.segment_visible(segment_id));
create policy segments_insert on airs_asset_library.topic_segments for insert to authenticated
  with check ((select airs_asset_private.is_admin()));
create policy segments_update on airs_asset_library.topic_segments for update to authenticated
  using ((select airs_asset_private.is_admin())) with check ((select airs_asset_private.is_admin()));
create policy mappings_read on airs_asset_library.asset_segment_mappings for select to authenticated
  using ((select airs_asset_private.is_admin()) or (review_status = 'approved'
    and airs_asset_private.segment_visible(segment_id) and airs_asset_private.asset_visible(asset_id)));
create policy mappings_insert on airs_asset_library.asset_segment_mappings for insert to authenticated
  with check ((select airs_asset_private.is_admin()));
create policy mappings_update on airs_asset_library.asset_segment_mappings for update to authenticated
  using ((select airs_asset_private.is_admin())) with check ((select airs_asset_private.is_admin()));

revoke all on all tables in schema airs_asset_library from public, anon, authenticated;
grant select, insert, update on airs_asset_library.assets, airs_asset_library.asset_sources,
  airs_asset_library.asset_versions, airs_asset_library.topic_segments,
  airs_asset_library.asset_segment_mappings to authenticated;
grant select, insert on airs_asset_library.version_reviews to authenticated;
grant select on airs_asset_library.storage_receipts to authenticated;
grant usage, select on all sequences in schema airs_asset_library to authenticated, service_role;
grant select, insert, update, delete on all tables in schema airs_asset_library to service_role;
revoke all on all functions in schema airs_asset_private from public, anon, authenticated;
grant execute on function airs_asset_private.is_admin(), airs_asset_private.is_member(),
  airs_asset_private.asset_visible(text), airs_asset_private.version_visible(uuid),
  airs_asset_private.source_visible(uuid), airs_asset_private.segment_visible(text)
  to authenticated;

-- RLS remains in effect inside these caller-privilege APIs.
create function airs_asset_library.get_delivery(p_asset_id text)
returns table(asset_id text, version_id uuid, sha256 text, bytes bigint,
              storage_bucket text, storage_path text, attribution text, license_code text)
language sql stable security invoker set search_path = '' as $$
  select a.asset_id, v.id, v.sha256, v.bytes, v.storage_bucket, v.storage_path,
         s.attribution, s.license_code
  from airs_asset_library.assets a
  join airs_asset_library.asset_versions v on v.id = a.selected_version_id
  join airs_asset_library.asset_sources s on s.id = a.current_source_id
  where a.asset_id = p_asset_id and airs_asset_private.asset_visible(a.asset_id);
$$;
create function airs_asset_library.recommend_models(p_airs_segment_id text, p_limit integer default 12)
returns table(asset_id text, title text, version_id uuid, sha256 text, relevance text, rationale text)
language sql stable security invoker set search_path = '' as $$
  select a.asset_id, a.title, a.selected_version_id, v.sha256, m.relevance, m.rationale
  from airs_asset_library.topic_segments s
  join airs_asset_library.asset_segment_mappings m on m.segment_id = s.segment_id
  join airs_asset_library.assets a on a.asset_id = m.asset_id
  join airs_asset_library.asset_versions v on v.id = a.selected_version_id
  where s.airs_segment_id = p_airs_segment_id and s.review_status = 'approved'
    and m.review_status = 'approved' and airs_asset_private.asset_visible(a.asset_id)
  order by case m.relevance when 'primary' then 0 else 1 end, a.title, a.asset_id
  limit greatest(0, least(coalesce(p_limit, 12), 100));
$$;
create function airs_asset_library.list_models(p_query text default '', p_tag text default null,
  p_limit integer default 24, p_offset integer default 0)
returns table(asset_id text, title text, description text, tags text[], concepts text[],
  educational_limitations text, version_id uuid, sha256 text, bytes bigint, total_count bigint)
language sql stable security invoker set search_path = '' as $$
  select a.asset_id, a.title, a.description, a.tags, a.concepts, a.educational_limitations,
    a.selected_version_id, v.sha256, v.bytes, count(*) over ()
  from airs_asset_library.assets a
  join airs_asset_library.asset_versions v on v.id = a.selected_version_id
  where airs_asset_private.asset_visible(a.asset_id)
    and (nullif(trim(p_query), '') is null or a.search_document @@ plainto_tsquery('simple', p_query))
    and (p_tag is null or p_tag = any(a.tags))
  order by a.title, a.asset_id
  limit greatest(0, least(coalesce(p_limit,24),100))
  offset greatest(0, least(coalesce(p_offset,0),1000000));
$$;
revoke all on function airs_asset_library.get_delivery(text),
  airs_asset_library.recommend_models(text, integer),
  airs_asset_library.list_models(text, text, integer, integer) from public, anon;
grant execute on function airs_asset_library.get_delivery(text),
  airs_asset_library.recommend_models(text, integer),
  airs_asset_library.list_models(text, text, integer, integer) to authenticated;

comment on schema airs_asset_library is 'Standalone AIRS asset module; integrate production identity and curriculum before deployment.';
comment on table airs_asset_library.version_reviews is 'Append-only human/system evidence. Imports never manufacture approvals.';
commit;
