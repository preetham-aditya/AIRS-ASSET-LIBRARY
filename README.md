# AIRS Asset Library — local workflow release

A curriculum-aware 3D asset library with a Next.js teacher workspace, a model review workflow, repeatable ingestion, and prepared PostgreSQL/Supabase integration.

**Local use requires no cloud account, AI API key or paid service.** The five supplied pilot assets remain unpublished until their evidence and approvals are complete. All original and previously processed GLBs are preserved.

## Windows quick start

1. Extract the ZIP into a **new folder**, keeping your existing repository while you try the update.
2. Use Node.js **24** and Python **3.10 or newer**. This delivery was tested with Node 24 and Python 3.12.
3. Run `setup.bat` once. It installs locked npm dependencies; internet is needed for this installation. No pip packages are required.
4. Run `start.bat`. It refreshes the catalog and starts Next.js. Open the localhost URL printed in the terminal.

Equivalent PowerShell commands, from the extracted project root:

```powershell
python scripts/project.py setup
python scripts/project.py ingest
npm.cmd run dev
```

If your installation uses the Windows Python launcher, replace `python` with `py -3`. `npm.cmd` avoids changing PowerShell execution policy. Stop with Ctrl+C. The app binds to the local computer.

For a production-mode **local** build:

```powershell
npm.cmd run build
npm.cmd start
```

This remains the local filesystem adapter. Production authentication, lesson-editor wiring and database integration must be completed in the actual AIRS application before deployment.

## Teacher workflow

Choose a topic segment. Primary mappings appear before supporting mappings, each with a relevance reason. An explicitly unmapped segment displays a coverage gap. Free-text topics in draft mode can match titles and concept tags without AI calls.

Choose **Load rest of the models** to browse, search and filter the full eligible draft library. Preview, rotate and zoom a model, add its selected version to the lesson, and export the selection. The payload carries an asset ID, version path, checksum and topic context. This is the integration boundary for the AIRS lesson editor; it does not write to production lessons.

The supplied models are clearly labelled unpublished. The published view is empty because source/licensing and scientific approvals are pending. That is the expected result.

## Reviewer workflow

Open the review workspace and choose an asset/version. Inspect it from several angles. Compare processed versions with their current original or repaired baseline. Enter your reviewer name, result and notes, then save. The record persists under `reports/` with the exact hashes of the displayed model and baseline.

Older browser reviews are retained, but their original format did not bind the observation to a file checksum. Rechecking clears that gap. A rejected version is never promoted just because it is smaller or technically valid. Scientific, source/licensing and target-device reviews remain separate.

## Ingestion and optional processing

```powershell
# Discover, hash, validate or reuse matching evidence, and regenerate metadata.
python scripts/ingestion/ingest.py

# Force fresh technical validation.
python scripts/ingestion/ingest.py --force-validation

# Attempt supported, unambiguous static-normal repair into new files.
python scripts/ingestion/ingest.py --repair

# Explicitly request a compression candidate for an asset.
python scripts/ingestion/ingest.py --optimize AIRS-0005
```

The normal ingestion command does not optimize or replace models. The optional repair/optimization paths preserve existing files and do not change the curated delivery selection. Unsupported or ambiguous cases remain review tasks.

Read `reports/ingestion-summary.json` after each run. The original brain retains its original normal errors while its selected processed version is technically usable. `complete_with_review` means the run completed and human decisions remain, not that publication is authorized.

## Add another asset

1. Place one primary GLB in `assets/raw/<new-asset-id>/`.
2. Run ingestion. Discovery needs no application-code edits.
3. Complete educational/source metadata in the curated catalog selected by `airs.config.json`. Newly discovered assets do not inherit the pilot's subject, grade or approvals.
4. Inspect validation and preview the model. Create and compare a separate processed candidate only when useful.
5. Choose its delivery candidate in curated metadata and add relevant segment mappings with reasons.
6. Complete the actual reviews before publication and re-run ingestion after metadata or model changes.

Edit the curated input, not `metadata/catalog.generated.json`. Pilot filenames and IDs are configuration/data, not branches in runtime code.

## Tests and Git

```powershell
# Unit, integration, optimizer and SQL policy tests.
python scripts/project.py test

# The above, TypeScript checks and a Next.js production build.
python scripts/project.py check
```

CI uses synthetic fixtures; the delivery report separately documents checks on all eight real model versions. See `docs/TEST_REPORT.md` for evidence and limits. See `docs/GIT_WORKFLOW.md` to import the included Git bundle into the existing clone without replacing `.git`.

For the optional real-browser checks (with local models present):

```powershell
npm.cmd ci --prefix tests/browser
npm.cmd exec --prefix tests/browser -- playwright install chromium
npm.cmd run build
npm.cmd run test:browser
```

The browser script starts the app and tests a disposable copy of the models/metadata. It saves its test report but does not change your real review decisions. Installing its browser is separate from normal setup.

The GitHub Actions configuration checks Linux and Windows when run remotely. It creates no deployment or cloud database. No remote CI result is claimed by this ZIP.

## Database and AIRS integration

`database/` contains migrations, private Storage policies and SQL regression tests. `scripts/storage/` supplies dry-run planning, optional upload/staging and authorized retrieval. Read `docs/DATABASE.md` before applying the schema to a Supabase development project.

The local application needs none of these cloud services. No production migration or upload was performed while preparing this release.

## Guides

- `docs/ARCHITECTURE.md`: ownership, data and teacher flows, integration boundary.
- `docs/OPERATIONS.md`: everyday commands, evidence and troubleshooting.
- `docs/GIT_WORKFLOW.md`: branch, check, commit, push and bundle import.
- `docs/DATABASE.md`: schema, RLS, private files and integration instructions.
- `docs/TEST_REPORT.md`: observed results and outstanding reviews.
- `CHANGELOG.md`: changes in this release.

Model rights come from their actual sources and remain pending verification. Inclusion in this development ZIP does not itself grant a license to redistribute or publish them.
