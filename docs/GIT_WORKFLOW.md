# Git workflow

## Starting point for this delivery

The uploaded project and GitHub `main` both resolve to `b577e47` (the merge of incremental validation). Implementation is on `feat/asset-library-workflow`. The uploaded `feat/conditional-repair` branch was preserved in the local history. The uploaded changes to the validator files were line endings; their behavior was preserved before extending evidence checks.

The delivery contains a Git bundle under `git-transfer/`. It carries the implementation commits and their ancestors. It does not contain the GLB binaries, secrets, installed packages, generated reports or the original `.git` folder.

## Bring the commits into your existing clone

First extract the completed ZIP into a **separate folder**. Do not replace your existing repository's `.git` directory. In your existing clone, check that your own work is committed or otherwise safely saved:

```powershell
cd C:\ai-ready-school\airs-asset-library
git status
git fetch origin
git bundle verify "C:\path\to\extracted\airs-asset-library\git-transfer\airs-asset-library-workflow.bundle"
git fetch "C:\path\to\extracted\airs-asset-library\git-transfer\airs-asset-library-workflow.bundle" refs/heads/feat/asset-library-workflow:refs/heads/feat/asset-library-workflow
git switch feat/asset-library-workflow
python scripts/project.py setup
python scripts/project.py check
python scripts/project.py ingest
git diff origin/main...HEAD --stat
git push -u origin feat/asset-library-workflow
```

Replace only the example extraction path. If a branch with that name already exists, inspect it and choose a different destination branch name; do not force-fetch over it. A failure on one command should be resolved before running the next.

This preserves your existing remote and history. Generated files rebuild using your local models. The updated ZIP includes the original eight model files unchanged, so the existing clone already has those same files if it matches the upload. If a model is missing, copy it from the ZIP's matching `assets/` path before ingestion.

Open a pull request from the implementation branch to `main`, read the diff and check CI, then merge. No force push or history rewriting is required.

## Every subsequent feature

```powershell
git switch main
git pull --ff-only
git switch -c feat/short-description
# Make the change and run the relevant check.
python scripts/project.py test
# For application or integration changes, also run:
python scripts/project.py check
git diff --check
git status
git add <specific-files-you-reviewed>
git commit -m "feat: describe the resulting behavior"
git push -u origin feat/short-description
```

Choose a small feature with a clear testable outcome. Add code and curated metadata to Git. GLBs, generated reports, build output, `node_modules`, API keys and credentials remain excluded. The reports and SHA-256 records describe exactly which local bytes were tested; code tests in CI use synthetic assets and do not require proprietary/source model binaries.

The CI configuration checks Linux and Windows. It uses the repository owner's GitHub Actions allowance; it creates no hosted database, storage subscription or deployment. Local `check` runs without GitHub.

## Reverting a feature

Use `git revert <commit>` on a new branch for a change that has already been shared. The source GLBs remain untouched by the pipeline, so rolling back code does not require replacing model originals. Generated metadata can be rebuilt by running ingestion again.
