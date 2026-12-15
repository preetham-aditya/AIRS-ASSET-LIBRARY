-- Requires Supabase Storage. Uses a new private bucket; does not modify other buckets.
begin;
insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
values ('airs-models', 'airs-models', false, 52428800, array['model/gltf-binary'])
on conflict (id) do nothing;
do $$
begin
  if exists (select 1 from storage.buckets where id = 'airs-models' and public) then
    raise exception 'Existing airs-models bucket is public. Resolve its ownership/configuration before migrating.';
  end if;
end;
$$;

create function airs_asset_private.object_visible(p_path text)
returns boolean language sql stable security definer set search_path = '' as $$
  select airs_asset_private.is_admin() or exists (
    select 1 from airs_asset_library.asset_versions v
    where v.storage_bucket = 'airs-models' and v.storage_path = p_path
      and airs_asset_private.version_visible(v.id));
$$;
revoke all on function airs_asset_private.object_visible(text) from public;
grant execute on function airs_asset_private.object_visible(text) to authenticated, anon;

create policy airs_models_read on storage.objects for select to authenticated
  using (bucket_id = 'airs-models' and airs_asset_private.object_visible(name));
-- Restrictive policies prevent a pre-existing broad Storage policy from opening
-- this bucket. They leave every other bucket unchanged.
create policy airs_models_read_guard on storage.objects as restrictive for select to authenticated, anon
  using (bucket_id <> 'airs-models' or airs_asset_private.object_visible(name));
create policy airs_models_insert_guard on storage.objects as restrictive for insert to authenticated, anon
  with check (bucket_id <> 'airs-models');
create policy airs_models_update_guard on storage.objects as restrictive for update to authenticated, anon
  using (bucket_id <> 'airs-models') with check (bucket_id <> 'airs-models');
create policy airs_models_delete_guard on storage.objects as restrictive for delete to authenticated, anon
  using (bucket_id <> 'airs-models');

-- Byte uploads are server-only. The uploader checks the content hash and uses
-- x-upsert:false. Service keys bypass RLS, so never expose them to the browser.
commit;
