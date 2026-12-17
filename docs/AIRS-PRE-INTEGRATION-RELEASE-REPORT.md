# AIRS 3D Asset Library pre-integration release report

## Release decision

**Ready for isolated local AIRS integration.** The standalone library can serve as the developer baseline for wiring lesson context and checking the version contract. A teacher pilot and production release remain on hold. The active catalog has zero production approvals. The future AIRS host still needs to enforce school and lesson access and resolve exact lesson attachments.

## Baseline and results

The original checkout was on `main` at `9315472` with pre-existing web changes. Fetching showed it six commits behind `origin/main`. The branch starts at `eac7230e7db8906a9399c1e49a0c49b59992a996`, the merge of [PR #4](https://github.com/preetham-aditya/AIRS-ASSET-LIBRARY/pull/4). That merge has the same tree as the populated BATCH-003 worktree at `42836d6`. The release worktree used copies of that worktree's binaries, review records and validation evidence. The two pre-existing worktrees retained their local changes.

| Measure | Before | After |
| --- | ---: | ---: |
| Registered assets | 43 | 43 |
| Local GLB versions | 56 | 56 |
| Model integrity | 56 files captured by path, size and SHA-256 | All 56 match the snapshot and registered hashes |
| Technical passes | 43 | 43 |
| Technical warning holds | 11 | 11 |
| Technical failures | 2 | 2 |
| Explicit curriculum links | 79 | 79 |
| Configured curriculum topics | 53 | 53 |
| Topics with direct Draft recommendations | 41 | 41 |
| Topics without direct Draft recommendations | 12 | 12 |
| Topics with Published recommendations | 0 | 0 |
| Production-approved assets | 0 | 0 |
| Populated delivery selections | 42 | 42 |
| Selected-pointer checksum fault | Draft export accepted a stale pointer | Draft export and teacher delivery reject it |
| Windows launcher | Exited on the placenta's missing eligible selection | Printed a usable loopback URL and served Draft discovery with holds |
| Original BATCH-003 intake rerun with source observations | 17 registered matches, 3 unresolved, 1 unmatched GLB | 18 registered matches, 2 deferred, 0 unmatched GLBs, repeated twice |
| Recommendations | Explicit segments were ranked. Custom keywords could search globally | Exact curriculum and subject scope applies before ranking |
| Browsing and search | Global eligible inventory with an optional subject label filter | Remaining eligible same-subject inventory with scoped search |
| Automated checks | 108 passed, 2 Windows skips in the final BATCH-003 audit | 120 passed, 2 Windows skips |
| Browser checks | 11 passed and 56 versions rendered in the final audit | 14 passed and all 56 versions rendered |

Baseline recommendation counts were recomputed against the unchanged BATCH-003 checkout. Each topic's direct Draft and Published count matches the new result. The previous browse view was global, so a baseline count of *remaining same-subject* models does not apply.

## Corrections and regression evidence

- **Selected version integrity.** Selection used to match the delivery pointer by path alone. The shared workbench gate now checks the owning asset path, unique registered version, selected variant and SHA-256, current technical digest and applicable rejection or publication checks. Earlier generated catalogs can recover a missing validation SHA field from the detailed report binding. Teacher preview and export verify the actual requested file bytes and preserve the Draft and Published gates. An isolated replay changed only the selected checksum. The baseline wrote an export, and the patched implementation returned 409. Tests also cover malformed selection data, foreign or nonexistent versions, stale validation, changed bytes, and valid Draft and Published fixtures. Storage staging applies exact pointer identity before building a plan.
- **Startup and partial catalog.** The strict ingestion exit status represented unresolved asset issues and could prevent `start.bat` from launching even after the generated catalog was written. `project.py launch` checks required configuration and generated catalog structure, opts into recoverable asset holds, and propagates initialization or application process errors. The actual Windows batch launcher printed `http://127.0.0.1:3192` during QA and served 53 topics with Draft recommendations. The placenta remained held. Automated tests exercised missing configuration, invalid or missing generated output, ingestion failure, and valid catalogs with or without holds and publication approvals.
- **Manifest reproducibility.** The Platonic Solids listing title and the GLB's embedded names did not satisfy the importer's filename-and-title agreement. The canonical import now uses exact listing identity and corroborated publisher SHA-256 to fill missing manifest digests, with deliberate deferrals sourced from the recorded observations. Two applying runs against an isolated copy of the populated catalog both matched all 18 original files to existing permanent IDs. AIRS-0032 matched through the verified publisher SHA-256. The catalog and original manifest remained byte-identical. Both runs reported exit 2 because the original intake also contains a notes file and two incomplete-download sidecars. The JSON reports distinguish these from the zero unmatched GLBs and two deliberate deferrals.
- **Subject-scoped discovery.** The local server resolves the exact segment's curriculum and subject and collects explicit links across grades before eligibility, contextual ranking and browsing. Custom topics require an unambiguous subject. Science, Biology, Physics and Chemistry use their own mappings. A single asset ID and GLB can appear in more than one subject where explicit links support it. The teacher response contains eligible selected versions only. It divides those into contextual suggestions and remaining same-subject models. Search, variant filters and paging operate on the scoped response. The UI clears the previous search and preview and discards stale discovery responses. Direct preview or insertion by asset ID enforces scope again. Published insertion also needs the exact approved topic mapping. The complete catalog and held versions remain accessible through the trusted local Visual review workflow.

The importer exit-status follow-up repeated both isolated BATCH-003 applies. Each returned `2` for three sidecars, with 18 already-registered assets, two deliberate deferrals and zero invalid or unmatched GLBs. The runs preserved all 43 catalog IDs and the exact bytes of all 56 model versions, the manifest and the source evidence. Isolated regression tests returned `3` for a failed copy, including when a sidecar was also present, and retained the successful registrations in the JSON report. See the [automation contract](OPERATIONS.md#import-an-acquisition-batch).

## Subject availability after the patch

Asset counts can overlap across subjects. Direct coverage counts use only explicit topic recommendations.

| Subject | Mapped assets | Draft eligible | Published eligible | Topics | With direct Draft | Without direct Draft | Significant holds |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Biology | 16 | 14 | 0 | 11 | 10 | 1 | Hand validation warning and placenta selection |
| Chemistry | 3 | 2 | 0 | 3 | 2 | 1 | pH meter tangent warning |
| Computer Science | 2 | 0 | 0 | 1 | 0 | 1 | Motherboard and hard drive tangent warnings |
| Fine Arts | 1 | 1 | 0 | 1 | 1 | 0 | Publication and content review pending |
| Geography | 4 | 2 | 0 | 4 | 2 | 2 | Earth Layers and River Bend tangent warnings |
| History | 1 | 1 | 0 | 1 | 1 | 0 | Publication and content review pending |
| Mathematics | 4 | 0 | 0 | 4 | 0 | 4 | All four originals held by tangent warnings |
| Physics | 3 | 2 | 0 | 3 | 2 | 1 | Electric Motor tangent warning |
| Science | 24 | 22 | 0 | 25 | 23 | 2 | Hand and placenta holds, plus the plant tropisms coverage gap |

Run `npm.cmd run report:coverage --prefix apps/web` to recreate `reports/pre-integration-curriculum-coverage.json`. It includes board or curriculum, grade, subject, chapter, topic, direct and remaining counts in both modes, and empty-state reasons.

## Verification and preservation

- `python scripts/project.py check` passed on Windows with Node 24.22.1 and Python 3.14.6. Python passed 56, GLB and geometry Node tests passed 23, workbench tests passed 26 with two Windows symlink skips, and database and adapter tests passed 15. Type generation, TypeScript and the production-mode local build passed. Turbopack retains the existing dynamic filesystem tracing warning.
- `python scripts/ingestion/ingest.py --force-validation --allow-asset-holds` freshly validated all 43 originals and 13 processed files in the release worktree. There were zero validation execution errors. The model-level technical outcomes remained unchanged.
- `python scripts/storage/sync_supabase.py` planned zero published objects. The explicit local Draft staging dry run planned 42 objects totaling 107,964,820 bytes. Neither dry run used network storage.
- `npm.cmd run test:browser` passed 14 Edge smoke checks and rendered all 56 catalog versions with no uncaught browser errors. It verified subject changes and an intercepted stale response, scoped browse and keyword search, empty Draft and Published cases, preview and camera controls, model identity over HTTP, review persistence in a disposable copy, and mobile viewport layout.
- The before/after model inventory CSVs agree for all 56 paths, sizes and hashes. The configured curated catalog, curriculum mappings and existing browser review report match their baseline bytes. All nine corrective versions still have pending visual verdicts, require human visual review, and remain outside the selected delivery pointers.
- Model rendering verifies loader, decoder and browser compatibility on the tested host. Human visual, scientific, historical, curriculum, licensing and school-device performance assessments remain release requirements.

## AIRS integration and open decisions

The developer integration entry point is the bottom-left footer of the existing **Create visualization** dialog under Morpheus → Lessons → New Lesson → Generate and approve lesson → Saved topic → Add Content → 3D Visualization. Place **3D Asset Library** before Cancel and Generate. The existing AI generator remains independent. The teacher flow inherits the subject from the authorized lesson.

The prepared PostgreSQL registry stores permanent asset IDs, immutable version UUIDs, SHA-256, attribution, source evidence, reviews and many-to-many mappings. A private bucket uses one deterministic immutable key per asset and model digest. The new scoped queries and the adapter were exercised against local PostgreSQL with Auth and Storage stubs. The current review endpoints assume a trusted loopback user. The AIRS gateway must resolve the real lesson and enforce teacher and school access, keep review access role-bound, and resolve student delivery from authorized immutable lesson attachments. Persist the version UUID and checksum with attribution. Signed URLs expire and belong only in the delivery response. Real Supabase Auth, private object behavior, tenancy and server configuration remain integration prerequisites. See [database integration](DATABASE.md).

Before a teacher pilot, reviewers must resolve the nine corrective candidates, verify scientific and historical accuracy, review curriculum links and source rights, and test representative school devices. Priority usability checks include the transparent apparatus, heavier anatomy models, and the teaching limitations of the volcano cutaway. Query profiling and an approved curriculum/subject index are optional when actual workload justifies them.

## Handover

- Branch `fix/pre-integration-release-gates`, base `eac7230e7db8906a9399c1e49a0c49b59992a996`. See the [branch comparison and commits](https://github.com/preetham-aditya/AIRS-ASSET-LIBRARY/compare/main...fix/pre-integration-release-gates) and [pull request search](https://github.com/preetham-aditya/AIRS-ASSET-LIBRARY/pulls?q=is%3Apr+head%3Afix%2Fpre-integration-release-gates).
- Verified implementation commit `c5aef72c8dfba6974a0ed35bf4ddca41c65b5bb0`.
- Local evidence is under the release worktree's ignored `reports/` directory. Git contains code, tests, prepared SQL and documentation. Source GLBs, private review records and build artifacts remain local.
- Additional infrastructure and API cost was **Rs. 0**. Production integration, remote migrations, model uploads and deployment were outside this release.
