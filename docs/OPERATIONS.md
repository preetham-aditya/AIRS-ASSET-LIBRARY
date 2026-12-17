# Operations and troubleshooting

## Each work session

Check `git status`, start or continue a feature branch, and run relevant tests before committing. Use `python scripts/project.py check` for application/integration changes. This runs tests, types and a build; it does not upload assets or deploy anything.

For model or metadata changes, run `python scripts/ingestion/ingest.py` and read `reports/ingestion-summary.json`. The strict ingestion command reports unresolved intake as an unsuccessful run. For interactive use, run `start.bat` or `python scripts/project.py launch`. The launcher starts after successful catalog generation even if individual assets are held, and stops on configuration, catalog, dependency or process failures. Generated reports and GLBs stay in the local asset backup.

## Authoritative inputs

`airs.config.json` selects the curated catalog, mappings, generated output and browser review report. The pilot points to the `batch-001` drafts. Older catalog files are preserved, but editing a file not selected by this configuration does not change the active library.

The configured mapping document can define `curriculum`, `grade`, `subject` and `chapter` on each segment. Segments without overrides use the document defaults. Reference the same asset ID from each relevant segment and give each link its own relevance, reason and review status. Keep proposed mappings pending with local draft IDs until the textbook edition and AIRS segment links are reviewed.

For unmapped topics, set `coverage_gap` to `missing_acquisition` when a known candidate still needs to be obtained, or `no_suitable_asset` when the learning objective lacks a suitable model. `coverage_note` can give readers additional evidence or context. Once a model is mapped, the workbench explains delivery holds using the catalog and validation state. Free-text search remains separate from topic recommendations.

Technical facts come from files and validation reports. Educational concepts, limitations, provenance and curriculum mappings come from curated input. Browser reviews identify exact bytes. Generated metadata merges these inputs and can be rebuilt.

## Import an acquisition batch

Keep the acquisition manifest and its `downloads/` folder together. Use the existing manifest format with a `batch` identifier and the `source_verified_candidates` and `unverified_candidates` arrays. The importer reconciles GLBs using an expected SHA-256, an embedded source URL, or agreement between names in the model and the download listing. For filenames that differ from their titles, supply independently observed listings in `source-evidence/source-evidence-index.json` or pass the file with `--source-observations`. Its `observations` array uses `source_url` and `published_filename` and can also include an `embedded_identity.skin_joint_count` observed at the source.

```powershell
$batch = 'C:\ai-ready-school\asset-intake\BATCH-003'
$evidence = 'metadata/source-evidence/BATCH-003/source-evidence-index.json'
python scripts/ingestion/import_batch.py $batch --source-observations $evidence --dry-run
```

The importer normalizes matching in memory against evidence keyed by an exact listing URL. An exact publisher SHA-256 can fill a missing manifest checksum when publisher and captured local evidence agree. Keep the original manifest, evidence and download bytes together. The importer accepts either an intake directory or an explicit manifest path. Review the dry-run report before running the same command without `--dry-run` to apply it.

| Exit code | Meaning |
| --- | --- |
| `0` | Clean result. An apply can report `registered`, `already_registered` or a recorded `deferred` candidate. A dry run can also report `would_register`. |
| `1` | Fatal invocation, initialization or execution error. The run cannot supply a complete report. |
| `2` | Intake needs reconciliation. Check missing or ambiguous matches, exact duplicates, invalid or unmatched GLBs, and unexpected files such as sidecars. |
| `3` | Failed apply or integrity conflict. Check failed copies, prior registration or existing original conflicts, unsafe destinations, duplicate catalog IDs, and catalog persistence errors. A dry run can also detect integrity conflicts. |

Exit `3` takes precedence over `2` when the same report contains both kinds of issue. The JSON on stdout retains its per-candidate `records` and separate `unexpected_files`, `invalid_files` and `unmatched_files` fields. It adds `status_counts`, `catalog_persistence_error`, `outcome` and `exit_code`. A partial apply reports completed registrations alongside failures. A failed catalog write records the error and marks registrations that could not proceed as `not_applied`. A fatal run or an early catalog integrity failure can stop before producing JSON. Retry an interrupted copy with the same manifest and observations to reuse any reserved IDs. If a crash leaves a `.import.lock` beside the curated catalog, remove it only after confirming no importer is running.

Automated acquisition must capture the current invocation's stdout and exit code together. Require a valid, fresh apply report for the requested batch with `dry_run: false`. Reject missing, malformed or stale reports and stop on any exit other than `0` or `2`. Require every required asset to be `registered` or `already_registered`, with no invalid or unmatched GLBs, failed copies, registration conflicts or catalog persistence failures. Advance past deferrals, duplicates or sidecars only when the acquisition workflow explicitly permits them. Exit `2` alone grants no permission to advance. Keep the original intake files for reconciliation. Finally, run strict `python scripts/ingestion/ingest.py` and verify the generated catalog's integrity before using it downstream.

Run `npm.cmd run report:coverage --prefix apps/web` to regenerate the local JSON coverage report for every configured topic. It reports direct recommendations and remaining subject inventory independently for both workspace modes.

| Result | Meaning | Next action |
| --- | --- | --- |
| Technical `passed` | Supported glTF rules passed for the recorded bytes | Continue the remaining reviews |
| Failed original, usable selected version | Original defect remains in history | Keep the original and assess the separate candidate |
| Unsupported extension information | Validator coverage is limited | Inspect the report and test rendering with the right decoder |
| `complete_with_review` | Ingestion finished; manual decisions remain | Address the review queue |
| Earlier visual pass / recheck | Historical observation without current hash binding | Review and save the current version |
| Rejected processed version | Known visual/geometry problem | Use the baseline or a separately corrected candidate |
| File changed | Current bytes differ from evidence | Re-run ingestion and review the new bytes |
| No relevant model | An explicit curriculum gap | Source a suitable model; do not force an adjacent concept |

Size and triangle warnings guide attention. They are not mandatory compression commands.

## Preview and review

Camera fitting, rotation and zoom do not edit the GLB. The viewer bundles a local Meshopt decoder. Loading successfully is not a scientific or visual approval.

For a processed model, compare matching structures from several viewpoints. Check proportions, orientation, parts, materials and educational relationships. A static comparison does not validate animations or morph targets. Record the limitation rather than approving untested behavior.

Saving a review archives the prior report. If another review is being saved, retry after that operation finishes. After a crash, remove a stale `.lock` only after confirming no app instance is saving a review.

The local reviewer uses a loopback-only development server. The production integration uses authenticated server-controlled roles. Do not expose this filesystem adapter as the AIRS production service.

## Troubleshooting

**PowerShell blocks npm.ps1:** use `npm.cmd` or the `.bat` launchers; no machine-wide policy change is required.

**Python missing:** try `py -3 scripts/project.py setup` and use that launcher for later commands. Reopen the terminal after installing Node/Python.

**Missing npm dependencies:** run setup. The ZIP excludes `node_modules`; locked installs restore it. Dependencies are installed once, not downloaded on each model preview.

**No models after cloning:** GLBs are excluded from Git. Copy the ZIP's `assets/` contents to matching locations, then ingest.

**Published list empty:** expected for the supplied drafts. Complete real reviews and the AIRS integration before production use.

**Candidate disappeared:** inspect changed/missing bytes, technical failures, a rejected review, or a curated path mismatch. Ingestion does not undo human rejection or select the smallest file.

**WebGL unavailable:** use a WebGL2-capable browser/device. A failed load must remain a failed load. The delivery's software-rendering browser tests are not school-device performance benchmarks.

**External textures rejected:** intake expects a self-contained GLB. Package the resources into a GLB or explicitly design a future bundle format. The current server and validator do not retrieve arbitrary external model resources.

**Old HTML preview:** the maintained viewer/reviewer is in `apps/web`. The old preview path points you to the new app and is no longer a hardcoded asset list.

**Supabase failure:** start with the dry-run plan and DATABASE.md. Server credentials stay in environment variables. Local work continues without them.

## Decisions that need evidence

Filenames do not establish source rights or anatomy. Node names do not establish valid educational labels. A high FPS reading on one computer does not establish target-device performance. A smaller technically valid file does not establish equivalent appearance. Keep those decisions attached to the exact model version and a reviewer.
