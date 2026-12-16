# PostgreSQL and private model storage

## What is implemented

The local library runs without a database account. This directory adds a **prepared Supabase integration**: executable SQL migrations, a private staging uploader, a teacher retrieval adapter, and executable database policy tests. It has not been connected to the AIRS production database or applied to a hosted project.

The real AIRS identity, organisation membership and curriculum tables were not supplied. The module therefore lives in `airs_asset_library`, with an explicit membership adapter in `airs_asset_private`. Before production integration, replace that adapter with the actual AIRS authorisation rules and link the actual lesson segment IDs. This module stores a central asset catalogue; it does not create a separate school/tenant system.

## Tables and relationships

| Table | Purpose | Identity / important rule |
| --- | --- | --- |
| `assets` | Reusable teaching asset, title, concepts, tags and selected delivery version | Stable `asset_id`; selected version and source must belong to this asset |
| `asset_versions` | One immutable GLB byte stream | Unique asset + SHA-256; size and storage path cannot change |
| `asset_sources` | Source, creator, licence, attribution and provenance snapshot | Immutable source snapshot; corrections create a new record |
| `storage_receipts` | Confirmation that uploaded bytes were downloaded and hashed | Only the trusted server uploader can write this table |
| `version_reviews` | Technical, visual, baseline, scientific, licence and performance decisions | Append-only; bound to the exact version hash; newest inserted decision wins |
| `topic_segments` | Teaching context and eventual AIRS segment identifier | Draft labels remain pending until linked and reviewed |
| `asset_segment_mappings` | Asset relevance to a particular segment | Primary/supporting role and rationale, separately reviewed |
| `airs_asset_private.memberships` | Temporary identity adapter | Explicit teacher/admin membership provisioned only by the database owner or trusted server |

```mermaid
erDiagram
  assets ||--o{ asset_versions : contains
  assets ||--o{ asset_sources : documents
  asset_versions ||--o{ version_reviews : evaluated_by
  asset_versions ||--o| storage_receipts : verified_by
  assets ||--o{ asset_segment_mappings : relevant_to
  topic_segments ||--o{ asset_segment_mappings : specifies
```

The selected version is a pointer to one immutable version. Smaller files and names containing `optimized` do not change this pointer. A new provenance snapshot also needs a new licence decision. This prevents an approval for one file or source from silently carrying over to another.

Indexes cover asset search text, tags, version lookups, recent review decisions, curriculum filters and segment-to-asset lookups. The teacher adapter uses `recommend_lesson_models()`, `list_lesson_models()` and `get_lesson_delivery()`. Each takes the AIRS segment ID resolved by the host from an authorized lesson. The exact segment supplies the curriculum and subject. Browsing joins approved mappings across grades within that curriculum and subject before search, count and pagination. The adapter can pass the IDs already shown as recommendations to exclude them from browsing. A missing subject or segment produces no results. The existing base queries remain available for the prepared registry's legacy callers.

## Publication and access rules

An administrator may review staging material. A teacher can read only a published asset's currently selected version, with all gates still satisfied. An authenticated account without library membership gets no asset rows. Anonymous requests get no catalogue access. Teachers cannot assign themselves membership or write approvals.

Publishing requires all of the following for the selected version:

- A matching trusted upload receipt and an existing private Storage object.
- An active provenance snapshot with source URL, creator, licence identifier, licence URL, attribution and permitted commercial use.
- A current technical pass referencing the file hash, validator version and detailed report hash, with zero errors/warnings and no truncation.
- A current rendered visual pass, scientific review with notes, licence review for the selected provenance snapshot, and performance review naming the tested device profile.
- For a processed model, a comparison against a different version of the same asset, bound to both hashes. The baseline must also have a current visual pass.

These are database decisions recorded by an authorised reviewer. Imported `publishable`, `eligibility`, browser FPS or reported licence strings cannot create them. Reviews remain separate from metadata ingestion. Performance approval records the device that was actually checked; a desktop measurement does not establish suitability for every classroom device.

A later failed/expired review, rejected selected version, withdrawn source or missing Storage object removes teacher access when the next request is evaluated. Previously issued signed URLs remain valid until their expiry; the retrieval adapter uses 60 seconds by default and permits at most 300 seconds. Supabase checks access when signing a private object, rather than on each subsequent signed-URL download. [Supabase Storage access control](https://supabase.com/docs/guides/storage/security/access-control)

The bucket is private because public-bucket downloads bypass the normal access policy. Restrictive policies also protect this bucket against a pre-existing broad Storage policy, while leaving other buckets alone. Authenticated clients cannot insert, overwrite, move or delete model objects. [Supabase bucket access models](https://supabase.com/docs/guides/storage/buckets/fundamentals)

Server secrets bypass RLS. They belong only in controlled ingestion/admin processes; the teacher adapter deliberately accepts a publishable key and the current user's JWT. [Supabase API key roles](https://supabase.com/docs/guides/getting-started/api-keys)

## Run the local checks

From the project root, in PowerShell:

```powershell
npm.cmd --prefix database ci
npm.cmd --prefix database test
python -m unittest discover -s tests -p "test_storage_sync.py" -v
```

The database suite uses PGlite with local Auth and Storage stubs. It executes all three prepared migrations and exercises teacher, admin and nonmember roles, publication gates, evidence immutability, withdrawal, baseline requirements, scope before pagination and broad-policy resistance. Separate adapter tests check scoped lookups and user-token signing. Storage tests exercise dry-run behavior, hashes, rejected files, path containment and idempotence.

These tests do **not** verify a hosted Supabase project's Auth service, Storage HTTP API, API schema exposure, network reliability or the real AIRS membership rules. Run integration checks against a disposable Supabase development project before connecting production. PGlite is a development test dependency only; it is not a proposed production database.

## Produce a storage plan without an account

```powershell
python scripts/storage/sync_supabase.py
```

This reads `generated_catalog` and `curriculum_mappings` from `airs.config.json` and writes `reports/storage-manifest.json`. It makes no network requests and needs no credentials. The default includes only explicitly published, locally eligible candidates. The current five draft assets are therefore skipped.

To inspect the private staging plan for the current candidates:

```powershell
python scripts/storage/sync_supabase.py --include-drafts --output reports/storage-staging-manifest.json
```

For baseline/source variants as well:

```powershell
python scripts/storage/sync_supabase.py --include-drafts --all-versions --output reports/storage-baseline-manifest.json
```

The second command includes non-rejected versions for internal review, including a technically failed source when present. It never publishes them. Known rejected variants are excluded even in this mode. Local SHA-256 and size are checked against the generated catalogue before creating a plan, and checked again before upload. Files outside `assets/raw/<asset_id>/` or `assets/processed/<asset_id>/`, path escapes, symlink escapes and changed files are refused.

Object paths are deterministic:

```text
<asset_id>/<sha256>/model.glb
```

No filename renaming or model conversion takes place. Files with the same bytes for the same asset share a version identity.

## Optional: connect a development Supabase project

This section is for the later integration step. The delivered local workflow does not require it.

1. Review `001_asset_library.sql`, `002_private_storage.sql` and `003_lesson_subject_scope.sql` against the real AIRS identity and curriculum schema before any isolated integration. These one-time migrations are ordered by filename.
2. Expose **only `airs_asset_library`** through the Supabase Data API. Keep `airs_asset_private` unexposed. Custom schemas need explicit API exposure in addition to SQL grants. [Supabase custom schemas](https://supabase.com/docs/guides/api/using-custom-schemas)
3. Provision known Supabase user IDs in `airs_asset_private.memberships` through the database owner or the trusted AIRS admin backend. Do not expose membership assignment to ordinary signed-in users. Replace this adapter with existing AIRS membership logic before production rollout.
4. Supply `SUPABASE_URL` and `SUPABASE_SECRET_KEY` to the controlled ingestion process. A legacy `SUPABASE_SERVICE_ROLE_KEY` is also accepted. The Python tool reads environment variables; it does not load a `.env` file automatically or write credentials into its report. Neither key belongs in a `NEXT_PUBLIC_*` variable.
5. Review the dry-run manifest, then run the explicitly mutating command:

```powershell
python scripts/storage/sync_supabase.py --include-drafts --apply --output reports/storage-staging-manifest.json
```

The uploader first verifies that the bucket is private. It creates missing draft metadata/source/version rows, uploads with `x-upsert: false`, downloads bytes to verify their SHA-256 and only then records the upload receipt. On repeat runs it downloads and hashes the existing object, avoiding another write. If existing bytes conflict with the immutable path, it stops. Retrying after a partial network failure is safe; review the result and rerun the same command.

The prepared bucket and script cap individual files at 50 MiB. Uploads use standard single-request HTTP; resumable upload support has not been added. For larger datasets or unreliable connections, a resumable uploader can be introduced after the current pilot. Supabase recommends resumable uploads for larger files, although standard uploads accept larger bodies within project limits. [Supabase standard uploads](https://supabase.com/docs/guides/storage/uploads/standard-uploads)

The importer creates missing rows rather than overwriting existing reviewed metadata or selections. An existing selected version/source remains selected. Newly imported alternatives need a deliberate administrator selection. It imports segment/mapping rows as **pending**, never as automatically approved. Inspect the returned manifest/result if a run stops part-way; database and Storage requests are not one distributed transaction, and unfinished records remain drafts.

No model data was uploaded during preparation of this release. Hosted storage/egress quotas and the real project's costs still need checking if cloud sync is later enabled. Local development does not consume those quotas.

## Recording reviews and publishing later

The review table is append-only. Add a new decision to correct or revoke a previous one. Use the exact version UUID and SHA from the registry and the authenticated reviewer's identity. Each passing review needs these additional fields:

| Kind | Required evidence / context |
| --- | --- |
| `technical` | `evidence.errors: 0`, `warnings: 0`, `truncated: false`, `validated_sha256`, `validator_version`, `report_sha256` |
| `visual` | `evidence.rendered: true`; review the actual version and record useful notes |
| `baseline` | `baseline_version_id`, `baseline_sha256`, `evidence.compared: true`; the baseline is a different version of the same asset |
| `scientific` | Nonempty review notes, with the actual curriculum/scientific assessment |
| `license` | `source_id` of the reviewed provenance snapshot; verified licence conditions |
| `performance` | `evidence.device_profile`; actual measurements/assessment for that classroom device |

The local visual-review report can supply evidence, but the uploader does not impersonate a production reviewer or manufacture approvals from it. Production review submission must be wired through the AIRS admin session. Only after the necessary evidence is recorded should the admin select the intended version/source and change `publication_status` to `published`. The database rejects that change when a gate is missing. Approve segment mappings separately against real AIRS lesson IDs.

## Next.js integration boundary

`database/integration/teacher-assets.mjs` has TypeScript declarations in the adjacent `.d.mts` file. Use it from an AIRS server route/action after obtaining the current user's session from the existing auth implementation:

```typescript
import { createTeacherAssetClient } from './teacher-assets.mjs';

const assets = createTeacherAssetClient({
  url: process.env.NEXT_PUBLIC_SUPABASE_URL!,
  publishableKey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
  accessToken: currentSupabaseUserAccessToken, // supplied by the existing AIRS auth layer
});

const suggestions = await assets.recommend(activeAirsSegmentId);
const cataloguePage = await assets.list({
  segmentId: activeAirsSegmentId,
  query: searchText,
  excludeAssetIds: suggestions.map((row) => row.asset_id),
  limit: 24,
  offset: 0,
});
const model = await assets.signedDelivery(chosenAssetId, activeAirsSegmentId);
```

Use the signed URL to load the model. At lesson save, recheck the user's lesson access, the exact approved topic mapping and the chosen version ID and checksum. Persist the asset ID, immutable version UUID, SHA-256 and attribution. On a later lesson open, the host needs an attachment resolver that checks student access to that lesson, authorizes the attached version and issues a fresh short-lived URL. The current adapter previews the currently selected eligible version and assumes the host has already authorized the lesson. Existing membership and Storage policies protect the registry. Before exposing the schema externally, AIRS must decide how its gateway or grants will restrict direct access to legacy queries and bind attachments to school and lesson permissions.

The planned entry point is **Morpheus → Lessons → New Lesson → Generate and approve lesson → Saved topic → Add Content → 3D Visualization → Create visualization dialog**. Place **3D Asset Library** in the bottom-left footer before Cancel and Generate. Inherit subject context from the authorized lesson. Keep the existing AI visualization generator independent.

For larger catalogs, inspect the subject join with real query plans. An expression index on normalized curriculum and subject for approved segments may help, alongside the existing segment-to-asset index. The prepared query migration adds no indexes.

The adapter verifies the database-returned path against the asset/hash identity and refuses arbitrary file paths, service tokens, secret API keys and unexpected signed-URL origins. Supabase still performs token validation and RLS. The actual AIRS session acquisition, school permissions and lesson-save action must be connected in its repository; this package does not invent them.
