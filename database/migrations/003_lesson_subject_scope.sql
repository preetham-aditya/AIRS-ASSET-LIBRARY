-- The AIRS server must resolve the segment from an authorized lesson.
begin;

create function airs_asset_library.lesson_subject_assets(p_airs_segment_id text)
returns table(asset_id text)
language sql stable security invoker set search_path = '' as $$
  select distinct m.asset_id
  from airs_asset_library.topic_segments lesson
  join airs_asset_library.topic_segments mapped
    on lower(trim(mapped.subject)) = lower(trim(lesson.subject))
    and lower(trim(mapped.curriculum)) = lower(trim(lesson.curriculum))
  join airs_asset_library.asset_segment_mappings m on m.segment_id = mapped.segment_id
  where lesson.airs_segment_id = p_airs_segment_id
    and nullif(trim(lesson.subject), '') is not null
    and nullif(trim(lesson.curriculum), '') is not null
    and lesson.review_status = 'approved'
    and mapped.review_status = 'approved' and mapped.airs_segment_id is not null
    and m.review_status = 'approved'
    and airs_asset_private.asset_visible(m.asset_id);
$$;

create function airs_asset_library.list_lesson_models(p_airs_segment_id text,
  p_query text default '', p_tag text default null, p_exclude_asset_ids text[] default '{}',
  p_limit integer default 24, p_offset integer default 0)
returns table(asset_id text, title text, description text, tags text[], concepts text[],
  educational_limitations text, version_id uuid, sha256 text, bytes bigint, total_count bigint)
language sql stable security invoker set search_path = '' as $$
  select a.asset_id, a.title, a.description, a.tags, a.concepts, a.educational_limitations,
    a.selected_version_id, v.sha256, v.bytes, count(*) over ()
  from airs_asset_library.lesson_subject_assets(p_airs_segment_id) scoped
  join airs_asset_library.assets a on a.asset_id = scoped.asset_id
  join airs_asset_library.asset_versions v on v.id = a.selected_version_id
  where (nullif(trim(p_query), '') is null or a.search_document @@ plainto_tsquery('simple', p_query))
    and (p_tag is null or p_tag = any(a.tags))
    and not exists (select 1 from unnest(p_exclude_asset_ids) excluded where excluded = a.asset_id)
  order by a.title, a.asset_id
  limit greatest(0, least(coalesce(p_limit,24),100))
  offset greatest(0, least(coalesce(p_offset,0),1000000));
$$;

create function airs_asset_library.recommend_lesson_models(p_airs_segment_id text, p_limit integer default 12)
returns table(asset_id text, title text, version_id uuid, sha256 text, relevance text, rationale text)
language sql stable security invoker set search_path = '' as $$
  select r.asset_id, r.title, r.version_id, r.sha256, r.relevance, r.rationale
  from airs_asset_library.recommend_models(p_airs_segment_id, p_limit) with ordinality
    as r(asset_id, title, version_id, sha256, relevance, rationale, position)
  where exists (select 1 from airs_asset_library.lesson_subject_assets(p_airs_segment_id) s where s.asset_id = r.asset_id)
  order by r.position;
$$;

create function airs_asset_library.get_lesson_delivery(p_airs_segment_id text, p_asset_id text)
returns table(asset_id text, version_id uuid, sha256 text, bytes bigint,
  storage_bucket text, storage_path text, attribution text, license_code text)
language sql stable security invoker set search_path = '' as $$
  select d.* from airs_asset_library.get_delivery(p_asset_id) d
  where exists (select 1 from airs_asset_library.lesson_subject_assets(p_airs_segment_id) s where s.asset_id = d.asset_id);
$$;

revoke all on function airs_asset_library.lesson_subject_assets(text),
  airs_asset_library.list_lesson_models(text, text, text, text[], integer, integer),
  airs_asset_library.recommend_lesson_models(text, integer),
  airs_asset_library.get_lesson_delivery(text, text) from public, anon;
grant execute on function airs_asset_library.lesson_subject_assets(text),
  airs_asset_library.list_lesson_models(text, text, text, text[], integer, integer),
  airs_asset_library.recommend_lesson_models(text, integer),
  airs_asset_library.get_lesson_delivery(text, text) to authenticated;

commit;
