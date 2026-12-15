# AIRS Asset Library — completion and handoff

**Date:** 15 December 2026  
**Release:** 0.2.0 — completed standalone local workflow  
**Implementation branch:** `feat/asset-library-workflow`  
**Verified GitHub base:** `b577e475825b6a216618d1a15d1e741926a6591e`  
**Additional infrastructure cost incurred:** ₹0

## What is complete

The uploaded intake project now contains a working Next.js teacher library and reviewer, repeatable asset ingestion, conservative optional processing, prepared PostgreSQL/Supabase integration and a version-controlled test workflow. The implementation follows the existing curriculum-first roadmap. It needs no AI API key, semantic service or paid infrastructure to run locally.

| Area | Delivered behavior |
| --- | --- |
| Teacher recommendations | The active topic segment selects explicitly mapped assets; primary models rank before supporting models, with relevance reasons. Unmapped segments show a coverage gap. |
| Library browsing | “Load rest of the models”, search, subject/version filters and pagination expose the wider draft library. |
| 3D interaction | Local GLB rendering, Meshopt decoding, rotation, zoom, camera reset and animation controls when the asset supports animation. |
| Lesson selection | Add the selected asset version to a local lesson selection and export a validated JSON payload with topic context and file identity. |
| Reviewer | Inspect each version, compare its baseline and save a persistent decision tied to exact model bytes. Prior reports are archived. |
| Ingestion | One command discovers assets, computes hashes, runs or reuses valid technical evidence, preserves curated input and regenerates the catalog/review queue. |
| Processing | Explicit repair/compression creates separate candidates. Original files and curated selections remain intact. Geometry checks detect the earlier musculature distortion. |
| Database preparation | Asset/version/source/review/topic-mapping tables, publication checks, RLS, private Storage policies, dry-run staging and authorized server retrieval adapter. |
| Development workflow | Locked dependencies, Windows setup/start launchers, local tests/typecheck/build, Linux/Windows CI configuration, documentation and a Git bundle. |

New asset discovery is data driven. To add another asset, place its primary GLB under a new asset-ID directory, ingest, complete its curated metadata and map the relevant topic segments. The application does not need a new hardcoded asset entry.

## Verification

The final run passed **105 automated tests** and **10 browser workflow checks**. TypeScript and the Next.js production build passed. All eight supplied versions rendered in the browser; the mobile layout was checked at 390 pixels with no overflow or uncaught browser error observed.

Tests cover stale validation evidence, same-size file changes, rejected variants, exact-byte review persistence, output-path protection, original-file preservation, lesson payload identity, database access rules and publication requirements. The database suite executes PostgreSQL behavior locally; remote HTTP interactions use mocks.

Every supplied GLB is **byte-for-byte unchanged**. The original browser review report is also unchanged. No model was autoapproved or published. See `docs/TEST_REPORT.md` and the included `reports/verification/` evidence for the detailed results and limits.

## Current model selection

| Asset | Selected draft version | Size | Technical result |
| --- | --- | ---: | --- |
| Human Brain | Existing optimized | 4.82 MB | Passed |
| Spinal Cord | Original | 2.06 MB | Passed |
| Neuron | Original | 2.64 MB | Passed |
| Synapse | Original | 0.52 MB | Passed |
| Skeletal Musculature | Original | 14.31 MB | Passed |

The raw brain still reports its original 1,016 vector errors and remains preserved. The repaired brain remains the processed comparison baseline. The previously distorted optimized musculature remains rejected and is excluded from teacher selection despite passing technical validation.

The new optimizer was tested on a disposable copy of the musculature: **14.31 MB to 5.93 MB**, a **58.55% reduction**, with identical decoded geometry and world/named-mesh bounds. This was a verification experiment, not an approval. Its report is included; its candidate file is not included or selected. The deliberate command `python scripts/ingestion/ingest.py --optimize AIRS-0005` can generate a separate candidate for your review later.

## Run it on your Windows computer

1. Extract the completed ZIP into a new folder while retaining your existing repository.
2. Use Node.js 24 and Python 3.10 or newer. The release was tested with Node 24 and Python 3.12.
3. Run `setup.bat` once to install the locked dependencies. This installation needs internet.
4. Run `start.bat`, then open the localhost address printed in the terminal.
5. Try a topic segment, preview a model, use “Load rest of the models”, add a selection and export it. Open the reviewer to compare versions.

Equivalent PowerShell commands from the extracted project root:

```powershell
python scripts/project.py setup
python scripts/project.py ingest
npm.cmd run dev
```

Use `py -3` instead of `python` if your installation uses the Windows Python launcher. `npm.cmd` avoids changing PowerShell execution policy. Local operation requires no Supabase project or Vercel AI Gateway key.

For a full local verification before a commit:

```powershell
python scripts/project.py check
```

## Git handoff

The uploaded history was preserved and the work was committed on `feat/asset-library-workflow`. The exact implementation head and commit list are recorded in `git-transfer/IMPLEMENTATION_COMMITS.txt` and the ZIP's `DELIVERY_MANIFEST.json`.

The ZIP omits `.git` and includes `git-transfer/airs-asset-library-workflow.bundle` instead. Import it into your existing clone to preserve both histories. Full copyable PowerShell commands are in `docs/GIT_WORKFLOW.md`; they verify the bundle, fetch its branch, run checks and push the feature branch. No force push is needed.

No authenticated GitHub connection was available in this session, so the branch was **not pushed** and no pull request or remote CI result is claimed. The local commits and bundle are ready for that step.

For future changes, use a small feature branch, run the relevant tests, inspect the diff, commit and push. Use `python scripts/project.py check` for application or integration changes. GLBs and generated reports remain outside normal Git history; they are included in this delivery ZIP and should be retained in the asset backup/storage process.

## What still needs real project decisions

The local software workflow is complete. The following facts cannot be inferred from a filename, validator pass or automated browser rendering:

- **Source and license:** attach the exact source, creator, applicable terms and attribution for each model. Existing source notes remain unverified.
- **Scientific and visual review:** confirm that each selected model accurately supports its mapped topic and save a review of the current bytes. Earlier visual observations are preserved but need current checksum binding.
- **Target-device suitability:** assess the selected model on the devices/network conditions used in schools.
- **AIRS production integration:** connect the prepared adapter and lesson payload to the actual authenticated AIRS application, its curriculum IDs and its lesson editor. Apply the database migrations to a development project before considering deployment.

These conditions are visible in the product. The supplied models are drafts, and the published library is intentionally empty until genuine approvals exist. No live Supabase resources were created or modified, and no paid API was called.

## Delivery contents

The ZIP includes source code and lockfiles, all eight original model versions, active curated metadata, generated evidence, the original inventory spreadsheet, operating guides, the full test report and the importable Git bundle. Dependencies, build caches, secrets and the original `.git` directory are excluded. `DELIVERY_MANIFEST.json` records package contents and checksums.

**Recommended next step:** run the local workspace, confirm the topic-segment experience, then complete the source and human review evidence for these five assets before expanding the library.
