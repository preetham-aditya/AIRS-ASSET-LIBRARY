# Verification report — 2026-12-15

## Result

The standalone local workflow passed **105 automated tests**, **10 real-browser workflow checks**, TypeScript checking and a Next.js production build. All **eight supplied GLB versions** decoded and rendered in the browser. The five selected delivery candidates passed technical validation. None is published: the remaining human reviews and provenance checks are explicitly represented in the catalog.

All eight GLBs and the original browser-review report are byte-for-byte identical to the uploaded project. No review approval was invented, no source model was overwritten, and no cloud migration, asset upload or paid API call was made.

## Automated test coverage

| Suite | Passed | What was exercised |
| --- | ---: | --- |
| Python | 48 | Intake and metadata, exact-byte evidence, pipeline orchestration, supported repairs, output-path protection, dry-run/staging and mocked upload behavior |
| Node pipeline and processing | 23 | Incremental validator caching/invalidation, report integrity, geometry regressions, conservative optimization and original-file preservation |
| Next.js application | 21 | Topic recommendations, search, selection, review persistence, stale evidence, exact-byte delivery, safe local writes and lesson export |
| Database and server adapter | 13 | Nine PostgreSQL-engine schema/RLS/publication/storage-policy cases and four mocked HTTP retrieval cases |
| **Total** | **105** | **No failures or skipped tests in the final run** |

The Python total includes 35 intake/metadata/repair/pipeline tests and 13 storage tests. The Node processing total includes 13 validator tests, six geometry tests and four optimizer tests. The complete final output is included as `reports/verification/test-suite.log`.

The database tests execute migrations and policies using PGlite, a PostgreSQL engine, with fixtures for the Supabase auth and Storage schemas. They verify actual SQL behavior, but do not constitute a live hosted Supabase integration test. Remote upload and signed retrieval HTTP behavior is mocked.

TypeScript checks and the Next.js production build passed. The standalone typecheck was also verified from a fresh application copy without pre-existing `.next` route types. The typecheck command generates those types before invoking TypeScript.

## Browser checks

The browser test starts the built application against a disposable project copy. It uses Chromium 158.0.8127.0 with software rendering and waits for the exact model checksum reported by the renderer. The report is `reports/verification/browser-smoke.json`.

1. Active topic-segment mappings rank primary models before supporting models.
2. The selected model renders and camera controls respond.
3. Lesson insertion/export retains the selected topic, exact version and draft status.
4. “Load rest of the models” and asset search work.
5. An unmapped topic remains an explicit curriculum coverage gap.
6. Unapproved pilot models are absent from published suggestions.
7. All eight versions render; the rejected musculature version cannot receive a pass through the review control.
8. Saving a review persists exact model and baseline hashes in the disposable fixture; the real review report remains unchanged.
9. The live local API rejects cross-origin mutation and unknown model paths.
10. The layout fits a 390-pixel mobile viewport, and no uncaught browser errors were observed.

Rendering proves that the tested viewer can load these versions. It does not approve their anatomy, educational suitability, appearance or performance on a school device. The rejected musculature is deliberately available to the reviewer for comparison; it is excluded from teacher selection.

## Supplied model results

Sizes use decimal MB (1 MB = 1,000,000 bytes). Technical validation used Khronos glTF Validator `2.0.0-dev.3.10`.

| Asset | Version | Size (MB) | Technical result | Delivery decision |
| --- | --- | ---: | --- | --- |
| Human Brain | Raw | 11.98 | Failed: 1,016 non-unit vector errors | Retained original; not selected |
| Human Brain | Repaired | 11.98 | Passed; two hints | Comparison baseline |
| Human Brain | Optimized | 4.82 | Passed; two informational messages | Selected draft candidate |
| Spinal Cord | Raw | 2.06 | Passed | Selected draft candidate |
| Neuron | Raw | 2.64 | Passed; 85 unused-object informational messages | Selected draft candidate |
| Synapse | Raw | 0.52 | Passed | Selected draft candidate |
| Skeletal Musculature | Raw | 14.31 | Passed | Selected draft candidate |
| Skeletal Musculature | Existing optimized | 5.97 | Passed; two informational messages | Rejected; not selected |

The five selected candidates total **24,348,608 bytes**. Technical totals across all versions are seven passed and one failed original. The original brain's failure remains visible; it is not erased by validating the repaired candidate.

Compressed versions report an unsupported-extension information message from this validator. Their extension-specific correctness is not established by the validator alone. They were also decoded using the viewer's bundled Meshopt support and checked separately for geometry changes.

## Optimization and the distorted musculature

The previous optimized musculature is a concrete example of why technical validity is insufficient. Its mesh/triangle counts match the source, yet its world-space extent changes from approximately `[0.6478, 1.7103, 0.2618]` to `[1175.9515, 4842.08965, 558.17585]`. The new comparison detects that regression at scene and named-mesh level. The existing file remains rejected and unchanged.

The optimized brain passes the comparison against its repaired baseline. Its maximum relative bound difference is approximately `0.0000023685` across 283 named meshes. This limited structural comparison remains separate from human visual approval.

An explicit compression experiment was run on a **temporary copy** of the original musculature using the new conservative optimizer:

| Measurement | Observed result |
| --- | --- |
| Original size | 14,314,536 bytes |
| Candidate size | 5,933,780 bytes |
| Reduction | 58.55% |
| Decoded geometry/content fingerprint | Identical |
| World-space and all 634 named-mesh bounds | Identical |
| Technical validation | Zero errors, zero warnings, two informational messages |
| Selected or published | No |

The compression policy avoids simplification, quantization, flattening and vertex reordering. The experiment's candidate is **not included in the delivery** and did not replace any existing model. Its report, `reports/verification/optimizer-musculature.json`, identifies it as a temporary verification run. The user can deliberately generate a fresh candidate using `--optimize AIRS-0005`, inspect it, and decide whether to select it.

## Preservation and evidence

`reports/verification/delivery-preservation.json` records the source and final SHA-256 values for all eight supplied GLBs and for `reports/browser-qa-report.json`. Every comparison is equal. The original report retains its four historical observations; the automated browser exercise writes only to its disposable copy.

Existing visual passes lack the newer checksum binding. They remain visible as historical observations and do not silently become current approvals. New review saves record the model hash, the comparison baseline where required, the reviewer and the time. Changes to either model invalidate the corresponding current evidence.

The final ingestion run reused all eight matching technical-validation results and returned `complete_with_review`, with no operational problems. Its review queue identifies visual review, a brain baseline review, scientific review and source/license verification as outstanding. Publication additionally requires the configured integration approvals and target-device assessment.

## Reproduction

From the extracted project root, after `setup.bat` or `python scripts/project.py setup`:

```powershell
python scripts/project.py test
python scripts/project.py check
python scripts/ingestion/ingest.py
```

Optional browser reproduction requires the separately installed test browser:

```powershell
npm.cmd ci --prefix tests/browser
npm.cmd exec --prefix tests/browser -- playwright install chromium
npm.cmd run build
npm.cmd run test:browser
```

The supplied browser report documents the actual packaged-Chromium run in the delivery environment. The default reproduction path uses Playwright's Chromium installation. Installation needs internet; normal local operation does not require an AI provider or cloud account.

## Practical limits

- Verification ran on Linux with Node 24.24.0 and Python 3.12.16. Windows launchers and a Windows CI job are supplied; native Windows execution and remote GitHub Actions execution are not claimed.
- The application uses a local filesystem adapter bound to the local computer. Production AIRS authentication, lesson-editor insertion, existing curriculum identifiers and deployment wiring require the actual AIRS application.
- PostgreSQL migrations and private Storage policies are prepared and tested locally; they were not applied to a live Supabase project.
- Scientific accuracy, source/license evidence, human visual approval and target-device performance remain outstanding. The teacher workspace therefore labels these models as drafts, and its published list is empty.
- Automated bounds and decoded-content comparisons cover the tested static cases. They are not a complete material, animation, morph-target or perceptual comparison; unsupported cases remain inconclusive and require separate review.
- No remote Git push occurred. The delivery includes an importable implementation branch; repository authentication is required to push it.

## Evidence index

- `reports/verification/test-suite.log`
- `reports/verification/browser-smoke.json`
- `reports/verification/delivery-preservation.json`
- `reports/verification/optimizer-musculature.json`
- `reports/ingestion-summary.json`
- `reports/gltf-validation/summary.json`
- `reports/gltf-validation-processed/summary.json`
- `reports/geometry-comparison/AIRS-0001.json`
- `reports/geometry-comparison/AIRS-0005.json`
- `metadata/catalog.generated.json`

