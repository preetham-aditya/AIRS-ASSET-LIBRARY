# AIRS asset library architecture

## Goal and boundaries

This repository owns reusable assets, their version history and review evidence, and a local teacher library demonstration. The educational unit used for recommendations is an active topic segment. A chapter is context, not permission to suggest every asset in that chapter.

The local app uses Next.js App Router, TypeScript, React and Three.js. It reads local JSON and GLBs while development continues without cloud services. PostgreSQL/Supabase migrations and a Storage adapter are supplied for the later AIRS integration. No embedding service, AI gateway or paid API is needed for this release.

The AIRS production application's authentication, organizations, lesson editor and curriculum identifiers were not supplied. The app therefore exports a version-specific lesson selection as its integration boundary. The database schema has an explicit role adapter rather than assuming every signed-in account is a teacher. See DATABASE.md before applying it in an existing project.

## Inputs and ownership

| Location | Owner | Meaning |
| --- | --- | --- |
| `assets/raw/<asset-id>/` | Sourcing | One unmodified primary GLB per asset ID |
| `assets/processed/<asset-id>/` | Processing | New repair/compression candidates; filenames do not imply approval |
| `airs.config.json` | Project configuration | Selects curated catalog, mappings and review/report paths |
| Curated catalog selected in config | Human curation | Title, concepts, provenance, source/licensing notes and version choice |
| Curriculum mappings selected in config | Curriculum review | Topic segment to asset relationships and relevance rationale |
| `reports/` | Validation and reviewers | Hash-bound evidence, historic reports and operational summaries |
| `metadata/catalog.generated.json` | Ingestion | Current technical facts joined to preserved curated metadata |
| `apps/web/` | Teacher/reviewer app | Suggestions, browsing, preview, selection and review UI |
| `database/` | AIRS integration | Isolated PostgreSQL schema, access policies and SQL regression tests |

Batch names and the five pilot assets live in data, not in recommendation or processing code. A new asset ID directory is discovered automatically. Educational tags, anatomical label mappings, license assertions and chapter relationships still need informed curation; they cannot be inferred safely from a filename.

## Ingestion and review

```mermaid
flowchart TD
    A["Original GLB + curated metadata"] --> B["Discover and hash files"]
    B --> C{"Current validation evidence?"}
    C -->|Yes| D["Reuse matching evidence"]
    C -->|No| E["Run Khronos validation"]
    E --> F{"Supported repair requested?"}
    F -->|Yes| G["Create a separate candidate"]
    F -->|No| H["Keep result and review needs"]
    G --> E
    D --> H
    H --> I["Generate catalog and select curated version"]
    I --> J["Browser comparison + human review"]
    J --> K{"Publication evidence complete?"}
    K -->|No| L["Remain an unpublished draft"]
    K -->|Yes| M["Explicit approved publication"]
```

Optional compression is a separate request. It does not overwrite an original, replace a curated delivery choice or clear review flags. Static geometry comparisons inspect decoded world bounds and mesh counts, including uniquely named mesh bounds. They can catch gross deformation such as the rejected musculature candidate, but cannot certify every anatomical detail or material. Animation and texture limitations are reported explicitly.

Technical validation answers whether the glTF data meets the validator's supported rules. The validator does not certify educational usefulness, appearance or scientific accuracy. `UNSUPPORTED_EXTENSION` means some content could not be inspected by that validator; the app still needs an appropriate decoder and a rendering check. The Three.js preview includes a local Meshopt decoder. See official references below.

## Teacher path

```mermaid
flowchart TD
    A["Curriculum topic or explicit subject"] --> S["Resolve subject and explicit curriculum links"]
    S --> B{"Eligible direct mappings?"}
    B -->|Yes| C["Rank primary then supporting models"]
    B -->|No| D["Show coverage gap"]
    C --> E["Preview, rotate and zoom"]
    D --> F["Load rest of the models"]
    C --> F
    F --> G["Search and filter remaining models in the active subject"]
    G --> E
    E --> H["Add the selected version to the lesson"]
    H --> I["Export version + checksum + topic context"]
```

The local Draft workspace supports keyword search for custom topics after subject selection. The server scopes the candidate set to explicit links in that curriculum and subject and checks delivery eligibility. Browse filters and pagination operate on that scoped set. An explicit segment without eligible direct mappings retains its coverage gap and can still browse other mapped models in the subject. Published insertion requires an approved mapping to the exact lesson segment.

## Evidence and version identity

The same filename can contain different bytes tomorrow. A technical pass, visual pass or baseline comparison is useful only if it refers to the bytes being served now. SHA-256 values therefore identify both candidate and baseline. Changing a file invalidates evidence tied to the old hash. Legacy browser records without hashes are retained as historical observations and do not establish current publication readiness.

The original human brain is retained with its original validation failure. Its repaired and optimized variants have separate evidence. The musculature raw model remains the selected candidate; its distorted optimized version remains rejected. These are data choices, not special branches in the application.

## Scaling

The folder/JSON workflow is suitable for local curation and the current pilot. The database separates assets, immutable versions, sources, reviews and segment mappings so one asset can support many lessons without duplicating its GLB. Files move to private object storage using immutable version paths; metadata remains in PostgreSQL. Teacher reads are restricted to published selected versions. Reviewers and administrators have separate access.

The local app verifies files directly and is not a high-traffic serving architecture. Once integrated into AIRS, use database queries and private Storage URLs for model delivery rather than scanning and hashing the asset directory on each request. Add pagination, thumbnails and measured performance budgets as volume and real device usage justify them. No model-volume target replaces curriculum coverage or review quality.

## Official implementation references

- Khronos validator and limitations: https://github.com/KhronosGroup/glTF-Validator
- Validator issue meanings: https://github.com/KhronosGroup/glTF-Validator/blob/main/ISSUES.md
- Three.js GLTFLoader and decoder integration: https://threejs.org/docs/pages/GLTFLoader.html
- Next.js installation and App Router: https://nextjs.org/docs/app/getting-started/installation
- Supabase row-level security: https://supabase.com/docs/guides/database/postgres/row-level-security
- Supabase Storage access policies: https://supabase.com/docs/guides/storage/security/access-control

Dependencies are pinned to the versions actually installed in this delivery. The main AIRS application still needs its own dependency compatibility review before copying components or applying migrations.
