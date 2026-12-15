AIRS Asset Intake - Batch 001

1. Extract this zip into a development folder (not production).
2. Copy exactly one primary GLB into each matching assets/raw/AIRS-xxxx folder.
   Keep the original filenames; do not modify the source models.
3. Open the extracted folder in VS Code. In PowerShell run:
      python scripts/audit_glb.py
   If Python is available through the Windows launcher instead:
      py scripts/audit_glb.py
4. Share reports/intake-report.json with the master development chat.
5. Record exact model page, creator, license URL and attribution from sourcing
   in metadata/catalog.json. Reported source/license fields are provisional.

No pip or npm packages are needed. Python 3 is required. The script reads files
and writes a report; it does not edit, compress, upload or download models.
Basic checks are not full glTF validation, browser rendering tests, license
verification or scientific approval. A nonzero exit code indicates missing,
multiple or failed files; the report is still written. Review warnings before
optimizing or publishing. No model files are included in this starter kit.
