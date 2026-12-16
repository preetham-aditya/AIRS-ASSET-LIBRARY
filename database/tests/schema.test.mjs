import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';

// Real PostgreSQL engine execution with minimal Supabase auth/storage STUBS.
// This tests SQL/RLS behavior, not Supabase HTTP, token verification or Storage.
const db = new PGlite();
const ADMIN = '10000000-0000-4000-8000-000000000001';
const TEACHER = '10000000-0000-4000-8000-000000000002';
const STRANGER = '10000000-0000-4000-8000-000000000003';
const V1 = '20000000-0000-4000-8000-000000000001';
const V2 = '20000000-0000-4000-8000-000000000002';
const BASE = '20000000-0000-4000-8000-000000000003';
const SOURCE = '30000000-0000-4000-8000-000000000001';
const A = 'a'.repeat(64), B = 'b'.repeat(64), C = 'c'.repeat(64);

before(async () => {
  await db.exec(`
    create role anon nologin; create role authenticated nologin;
    create role service_role nologin bypassrls;
    create schema auth; create schema storage;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    grant usage on schema auth, storage to authenticated, anon, service_role;
    grant execute on function auth.uid() to authenticated, anon, service_role;
    create table storage.buckets(id text primary key, name text, public boolean,
      file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects(id uuid default gen_random_uuid() primary key,
      bucket_id text references storage.buckets(id), name text, unique(bucket_id,name));
    alter table storage.objects enable row level security;
    grant select,insert,update,delete on storage.objects to authenticated,anon,service_role;
  `);
  for (const name of ['001_asset_library.sql', '002_private_storage.sql', '003_lesson_subject_scope.sql']) {
    await db.exec(await readFile(fileURLToPath(new URL(`../migrations/${name}`, import.meta.url)), 'utf8'));
  }
});
after(async () => db.close());

async function rejected(sql, pattern = /./) {
  await db.exec('savepoint expected_error');
  try { await assert.rejects(() => db.exec(sql), pattern); }
  finally { await db.exec('rollback to expected_error; release expected_error;'); }
}
async function asUser(user, fn, role = 'authenticated') {
  await db.exec(`set local role ${role}; select set_config('request.jwt.claim.sub','${user}',true);`);
  try { return await fn(); } finally { await db.exec('reset role'); }
}
async function fixture(fn) {
  await db.exec('begin');
  try {
    await db.exec(`
      insert into auth.users values ('${ADMIN}'), ('${TEACHER}'), ('${STRANGER}');
      insert into airs_asset_private.memberships(user_id,role) values ('${ADMIN}','admin'),('${TEACHER}','teacher');
      insert into airs_asset_library.assets(asset_id,title) values ('TEST-1','Visible candidate'),('TEST-2','Draft');
      insert into airs_asset_library.asset_sources(id,asset_id,source_sha256,source_url,creator,
        license_code,license_url,attribution,commercial_use_allowed)
        values ('${SOURCE}','TEST-1','${C}','https://example.test/model','Fixture creator',
        'CC0-1.0','https://example.test/license','Fixture attribution',true);
      insert into airs_asset_library.asset_versions(id,asset_id,sha256,bytes,variant,requires_baseline,storage_path,original_filename)
        values ('${V1}','TEST-1','${A}',100,'raw',false,'TEST-1/${A}/model.glb','raw.glb'),
        ('${V2}','TEST-1','${B}',80,'optimized',true,'TEST-1/${B}/model.glb','opt.glb'),
        ('${BASE}','TEST-1','${C}',100,'repaired',true,'TEST-1/${C}/model.glb','repaired.glb');
      insert into airs_asset_library.storage_receipts(version_id,sha256,bytes)
        select id,sha256,bytes from airs_asset_library.asset_versions;
      insert into storage.objects(bucket_id,name)
        select storage_bucket,storage_path from airs_asset_library.asset_versions;
      update airs_asset_library.assets set selected_version_id='${V1}', current_source_id='${SOURCE}' where asset_id='TEST-1';
    `);
    await fn();
  } finally { await db.exec('rollback'); }
}
async function approve(version = V1, digest = A, omit = '') {
  for (const kind of ['technical', 'visual', 'scientific', 'license', 'performance'].filter(k => k !== omit)) {
    await db.query(`insert into airs_asset_library.version_reviews
      (asset_id,version_id,sha256,kind,verdict,reviewer_id,reviewer_name,notes,source_id,evidence)
      values ('TEST-1',$1,$2,$3,'pass',$4,'Test reviewer','Synthetic SQL fixture only',$5,$6)`,
    [version,digest,kind,ADMIN,kind === 'license' ? SOURCE : null,
     JSON.stringify({errors:0,warnings:0,truncated:false,validated_sha256:digest,
       report_sha256:C,validator_version:'test',rendered:true,device_profile:'test fixture'})]);
  }
}
async function publish() {
  await db.exec("update airs_asset_library.assets set publication_status='published' where asset_id='TEST-1'");
}
const rows = async (sql) => (await db.query(sql)).rows;

test('lesson queries scope approved inventory before search, count, pagination and signed delivery lookup', async () => fixture(async () => {
  await approve();
  await publish();
  await db.exec(`insert into airs_asset_library.topic_segments
    (segment_id,airs_segment_id,title,curriculum,subject,grade,review_status,reviewed_by,reviewed_at)
    values ('mapped','science-mapped','Mapped topic','NCERT','Science','7','approved','${ADMIN}',now()),
    ('gap','science-gap','Different topic','NCERT',' science ','11','approved','${ADMIN}',now()),
    ('math','math-topic','Mathematics','NCERT','Mathematics','7','approved','${ADMIN}',now()),
    ('blank','missing-subject','No subject','NCERT',null,'7','approved','${ADMIN}',now());
    insert into airs_asset_library.asset_segment_mappings(asset_id,segment_id,relevance,rationale,review_status,reviewed_by,reviewed_at)
    values ('TEST-1','mapped','primary','Exact curriculum match','approved','${ADMIN}',now()),
    ('TEST-2','gap','supporting','Draft remains hidden','approved','${ADMIN}',now());`);
  await asUser(TEACHER, async () => {
    const listing = await rows("select * from airs_asset_library.list_lesson_models('science-gap', 'Visible', null, '{}', 1, 0)");
    assert.deepEqual(listing.map((row) => row.asset_id), ['TEST-1']);
    assert.equal(Number(listing[0].total_count), 1);
    assert.deepEqual(await rows("select * from airs_asset_library.list_lesson_models('science-gap', '', null, '{TEST-1}')"), []);
    assert.deepEqual(await rows("select * from airs_asset_library.list_lesson_models('science-gap', '', null, '{}', 1, 1)"), []);
    for (const segment of ['math-topic', 'missing-subject', 'unknown']) {
      assert.deepEqual(await rows(`select * from airs_asset_library.list_lesson_models('${segment}', 'Visible')`), []);
      assert.deepEqual(await rows(`select * from airs_asset_library.get_lesson_delivery('${segment}', 'TEST-1')`), []);
    }
    assert.equal((await rows("select * from airs_asset_library.get_lesson_delivery('science-gap', 'TEST-1')"))[0].sha256, A);
    assert.equal((await rows("select * from airs_asset_library.recommend_lesson_models('science-mapped')"))[0].asset_id, 'TEST-1');
    assert.deepEqual(await rows("select * from airs_asset_library.recommend_lesson_models('science-gap')"), []);
  });
  await asUser(STRANGER, async () => assert.deepEqual(await rows("select * from airs_asset_library.list_lesson_models('science-gap')"), []));
}));

test('migrations create private bucket and RLS on every module table', async () => {
  const tables = await rows(`select tablename, rowsecurity from pg_tables
    where schemaname in ('airs_asset_library','airs_asset_private')`);
  assert.equal(tables.length, 8);
  assert.ok(tables.every(t => t.rowsecurity));
  assert.equal((await rows("select public from storage.buckets where id='airs-models'"))[0].public, false);
});

test('drafts are invisible to teachers; nonmembers and anonymous users cannot read', async () => fixture(async () => {
  await asUser(TEACHER, async () => {
    assert.deepEqual(await rows('select * from airs_asset_library.assets'), []);
    assert.deepEqual(await rows('select * from airs_asset_library.asset_versions'), []);
    assert.deepEqual(await rows('select * from storage.objects'), []);
    await rejected(`insert into airs_asset_private.memberships(user_id,role) values ('${TEACHER}','admin')`, /permission denied/i);
    await rejected("insert into airs_asset_library.assets(asset_id,title) values ('X','Forbidden')", /row-level security/i);
  });
  await asUser(STRANGER, async () => assert.deepEqual(await rows('select * from airs_asset_library.assets'), []));
  await asUser('', async () => {
    await rejected('select * from airs_asset_library.assets', /permission denied/i);
    assert.deepEqual(await rows('select * from storage.objects'), []);
  }, 'anon');
  await asUser(ADMIN, async () => assert.equal((await rows('select * from airs_asset_library.asset_versions')).length, 3));
}));

test('publication requires independent approvals, receipt and complete provenance', async () => fixture(async () => {
  await rejected("update airs_asset_library.assets set publication_status='published' where asset_id='TEST-1'", /publication blocked/i);
  await approve(V1,A,'scientific');
  await rejected("update airs_asset_library.assets set publication_status='published' where asset_id='TEST-1'", /publication blocked/i);
  await approve();
  await asUser(ADMIN, publish); // Trigger must work for a real RLS-bound admin.
  await asUser(TEACHER, async () => {
    assert.equal((await rows('select * from airs_asset_library.assets')).length, 1);
    assert.equal((await rows('select * from airs_asset_library.asset_versions')).length, 1);
    assert.equal((await rows('select * from airs_asset_library.asset_sources')).length, 1);
    assert.equal((await rows("select * from airs_asset_library.get_delivery('TEST-1')"))[0].sha256, A);
    assert.equal((await rows("select * from airs_asset_library.list_models('Visible')"))[0].asset_id, 'TEST-1');
    assert.deepEqual(await rows("select * from airs_asset_library.list_models('unrelated')"), []);
    assert.deepEqual(await rows("select * from airs_asset_library.list_models('', 'missing-tag')"), []);
    assert.equal((await rows('select * from storage.objects'))[0].name, `TEST-1/${A}/model.glb`);
    assert.deepEqual(await rows('select * from airs_asset_library.version_reviews'), []);
    await rejected(`insert into airs_asset_library.storage_receipts(version_id,sha256,bytes) values('${V1}','${A}',100)`, /permission denied/i);
  });
  await asUser(STRANGER, async () => assert.deepEqual(await rows("select * from airs_asset_library.get_delivery('TEST-1')"), []));
  await asUser(ADMIN, async () => {
    assert.equal((await rows('select * from airs_asset_library.list_models()')).length, 1);
    assert.deepEqual(await rows("select * from airs_asset_library.get_delivery('TEST-2')"), []);
  });
}));

test('rejected version and missing uploaded object remain blocked even with pass reviews', async () => fixture(async () => {
  await approve();
  await db.exec(`update airs_asset_library.asset_versions set disposition='rejected' where id='${V1}'`);
  await rejected("update airs_asset_library.assets set publication_status='published' where asset_id='TEST-1'", /publication blocked/i);
  await db.exec(`update airs_asset_library.asset_versions set disposition='candidate' where id='${V1}';
    delete from storage.objects where name='TEST-1/${A}/model.glb';`);
  await rejected("update airs_asset_library.assets set publication_status='published' where asset_id='TEST-1'", /publication blocked/i);
}));

test('later failed review or withdrawn source immediately removes teacher access', async () => fixture(async () => {
  await approve(); await publish();
  await db.exec(`insert into airs_asset_library.version_reviews
    (asset_id,version_id,sha256,kind,verdict,reviewer_id,reviewer_name,evidence,recorded_at)
    values ('TEST-1','${V1}','${A}','visual','fail','${ADMIN}','Test reviewer','{}','2000-01-01');`);
  await asUser(TEACHER, async () => {
    assert.deepEqual(await rows('select * from airs_asset_library.assets'), []);
    assert.deepEqual(await rows('select * from storage.objects'), []);
  });
  await approve();
  await db.exec(`update airs_asset_library.asset_sources set withdrawn=true where id='${SOURCE}'`);
  await asUser(TEACHER, async () => assert.deepEqual(await rows("select * from airs_asset_library.get_delivery('TEST-1')"), []));
}));

test('versions, provenance and review history cannot be silently rewritten', async () => fixture(async () => {
  await approve();
  await rejected(`update airs_asset_library.asset_versions set bytes=101 where id='${V1}'`, /immutable/i);
  await rejected(`update airs_asset_library.asset_sources set license_code='changed' where id='${SOURCE}'`, /immutable/i);
  await rejected('update airs_asset_library.version_reviews set verdict=\'fail\'', /append-only/i);
  await rejected('delete from airs_asset_library.version_reviews', /append-only/i);
  await rejected(`update airs_asset_library.assets set selected_version_id='${V1}' where asset_id='TEST-2'`, /foreign key/i);
  await rejected(`insert into airs_asset_library.version_reviews
    (asset_id,version_id,sha256,kind,verdict,reviewer_id,reviewer_name,evidence)
    values ('TEST-1','${V1}','${A}','technical','pass','${ADMIN}','Test reviewer','{"errors":0}')`, /check constraint/i);
}));

test('processed version needs a different matching baseline with a current visual pass', async () => fixture(async () => {
  await approve(V2,B);
  await db.exec(`update airs_asset_library.assets set selected_version_id='${V2}' where asset_id='TEST-1'`);
  await rejected("update airs_asset_library.assets set publication_status='published' where asset_id='TEST-1'", /publication blocked/i);
  await rejected(`insert into airs_asset_library.version_reviews
    (asset_id,version_id,sha256,kind,verdict,reviewer_id,reviewer_name,evidence,baseline_version_id,baseline_sha256)
    values ('TEST-1','${V2}','${B}','baseline','pass','${ADMIN}','Test reviewer','{"compared":true}','${V2}','${B}')`, /check constraint/i);
  await db.exec(`insert into airs_asset_library.version_reviews
    (asset_id,version_id,sha256,kind,verdict,reviewer_id,reviewer_name,evidence,baseline_version_id,baseline_sha256)
    values ('TEST-1','${V2}','${B}','baseline','pass','${ADMIN}','Test reviewer','{"compared":true}','${BASE}','${C}')`);
  await rejected("update airs_asset_library.assets set publication_status='published' where asset_id='TEST-1'", /publication blocked/i);
  await approve(BASE,C); await publish();
  await asUser(TEACHER, async () => {
    const versions = await rows('select sha256 from airs_asset_library.asset_versions');
    assert.deepEqual(versions, [{sha256:B}]);
  });
}));

test('recommendations require approved exact segment and mapping, never chapter overlap', async () => fixture(async () => {
  await approve(); await publish();
  await db.exec(`insert into airs_asset_library.topic_segments
    (segment_id,airs_segment_id,title,review_status,reviewed_by,reviewed_at)
    values ('draft-1','real-segment-1','Relevant segment','approved','${ADMIN}',now()),
    ('draft-2','real-segment-2','Same chapter, different concept','approved','${ADMIN}',now());
    insert into airs_asset_library.asset_segment_mappings(asset_id,segment_id,relevance,rationale)
    values ('TEST-1','draft-1','primary','Exact concept');`);
  await asUser(TEACHER, async () => assert.deepEqual(await rows("select * from airs_asset_library.recommend_models('real-segment-1')"), []));
  await db.exec(`update airs_asset_library.asset_segment_mappings set review_status='approved', reviewed_by='${ADMIN}', reviewed_at=now()`);
  await asUser(TEACHER, async () => {
    assert.equal((await rows("select * from airs_asset_library.recommend_models('real-segment-1')"))[0].asset_id, 'TEST-1');
    assert.deepEqual(await rows("select * from airs_asset_library.recommend_models('real-segment-2')"), []);
  });
}));

test('restrictive storage guards resist broad existing policies without changing other buckets', async () => fixture(async () => {
  await approve(); await publish();
  await db.exec(`create policy unrelated_broad_read on storage.objects for select to authenticated,anon using(true);
    create policy unrelated_broad_insert on storage.objects for insert to authenticated,anon with check(true);
    create policy unrelated_broad_update on storage.objects for update to authenticated,anon using(true) with check(true);
    create policy unrelated_broad_delete on storage.objects for delete to authenticated,anon using(true);
    insert into storage.buckets(id,name,public) values ('unrelated','unrelated',false);
    insert into storage.objects(bucket_id,name) values ('unrelated','example');`);
  await asUser(TEACHER, async () => {
    assert.equal((await rows("select * from storage.objects where bucket_id='airs-models'")).length, 1);
    await rejected("insert into storage.objects(bucket_id,name) values ('airs-models','forbidden')", /row-level security/i);
    assert.equal((await db.query("delete from storage.objects where bucket_id='airs-models' returning name")).rows.length, 0);
    assert.equal((await rows("select * from storage.objects where bucket_id='unrelated'")).length, 1);
  });
  await asUser('', async () => {
    assert.deepEqual(await rows("select * from storage.objects where bucket_id='airs-models'"), []);
    assert.equal((await rows("select * from storage.objects where bucket_id='unrelated'")).length, 1);
  }, 'anon');
}));
