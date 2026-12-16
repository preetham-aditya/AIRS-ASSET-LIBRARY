# AIRS asset library web workspace

This app is the local teacher selection and visual review interface. It uses Next.js App Router, React, TypeScript and Three.js. It reads the generated asset catalog and the curriculum mapping file selected by the root `airs.config.json`.

## Start

From the library root:

```powershell
python scripts/project.py setup
python scripts/project.py launch
```

Open <http://127.0.0.1:3000>. For a production build of the local workspace, use `npm.cmd run build --prefix apps/web`, then `npm.cmd start --prefix apps/web`. The checked-in scripts bind to loopback. `AIRS_LIBRARY_ROOT` can point to a different local library folder; it is a server environment variable, never a browser value.

The development, build and start scripts use a portable Node launcher that disables Next.js telemetry before loading the framework.

## Teacher workflow

1. Select an active topic segment. A known segment uses its explicit asset mappings. An empty mapping is shown as a curriculum gap, even when another model shares words with the chapter.
2. When describing a new Draft topic, choose a subject. Title and concept-tag matching searches that subject's explicit curriculum mappings.
3. Preview a suggested model. The camera controls work with mouse, touch and keyboard focus; the model geometry is not modified.
4. Choose **Load rest of the models** to search and filter the remaining eligible candidates for the active subject. Eligible cross-grade mappings remain available.
5. Add a model to the lesson plan. The selection retains the topic, model ID, selected version and SHA-256.
6. Export the selection. The server rechecks the current candidate and file hash, then saves a JSON copy in `reports/lesson-selections/` and downloads the same payload.

The current pilot runs in **Draft workspace**. Draft exports explicitly disallow production publication. **Published library** shows only assets with explicit publication status and all required approvals; published recommendations and exports also require approved AIRS topic mappings. The uploaded pilot has no published assets.

This repository is not connected to the production AIRS lesson editor. Exported selection JSON is the integration boundary. Production integration must replace the local store with the authenticated database/storage service and connect insertion to the existing editor.

## Visual review

The Visual review tab discovers versions from metadata. It never embeds the pilot asset list in application code. Processed models can be compared beside an original or repaired baseline. A pass requires a rendered model, reviewer name, current file SHA-256, and an explicit current-baseline comparison for processed versions. The browser hashes the actual response bytes; the server independently verifies them before saving.

Reviews are persisted to the configured `browser_qa_report`; previous documents are archived in the adjacent `browser-qa-history` folder. Saved reviews immediately appear in the UI. Run ingestion to refresh generated metadata and downstream publication eligibility. A changed model or baseline invalidates that evidence. Earlier reports without checksums are visible as historical reviews and cannot clear publication gates. A curator's rejection remains effective; correct the file as a new version instead of overwriting that rejection.

Visual review does not certify scientific accuracy, license compliance or device performance. Load timings describe only the current device. Current decoder support includes Meshopt through the pinned Three.js release. Unsupported Draco/KTX2 assets need separately configured local decoders before use; the app reports the load error rather than fetching a CDN decoder.

## Local API

| Route | Purpose |
| --- | --- |
| `GET /api/library?view=context` | Curriculum topic and subject options, also returned by the bare route. |
| `GET /api/library?view=discovery` | Requires `mode` and an exact `segment_id` or custom `subject`. Accepts optional `topic_text`; returns scoped suggestions and remaining eligible assets. |
| `GET /api/library?view=review` | The trusted local review workspace's complete catalog and review state. |
| `GET /api/model` | Exact GLB bytes for `asset_id`, `path` and `sha256`. Teacher previews require `mode` and subject context. Local administrative inspection uses `view=review`. |
| `POST /api/reviews` | Persist a human visual review and checksum-bound baseline. Requires same-origin localhost JSON. |
| `POST /api/selections` | Revalidate and export a lesson selection. Requires same-origin localhost JSON. |

The app is a loopback-only workspace, with no public authentication layer. Do not deploy its filesystem routes as public APIs. The Supabase integration uses its own authenticated access and publication policies.

## Verification

```powershell
npm.cmd test --prefix apps/web
npm.cmd run typecheck --prefix apps/web
npm.cmd run build --prefix apps/web
npm.cmd run report:coverage --prefix apps/web
```

Tests use synthetic models and temporary folders. They cover topic ranking and gaps, stale evidence, variant rejection, context inheritance, review history, baseline checks, path and origin boundaries, and publication constraints. They never write a visual approval for the real pilot models.

The root test report records actual model rendering and browser smoke checks separately. No test substitutes for a scientific or source-license review.
