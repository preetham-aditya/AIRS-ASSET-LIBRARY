import { promises as fs } from 'node:fs';
import path from 'node:path';
import { resolveSubjectScope, segmentKey } from '../lib/catalog';
import { discover, libraryRoot, loadLibrary } from '../lib/local-store';

async function main() {
  const root = libraryRoot();
  const snapshot = await loadLibrary(root, false);
  const subjects = new Map<string, { mapped: Set<string>; draft: Set<string>; published: Set<string>;
    topics: number; withDraftRecommendations: number; withPublishedRecommendations: number }>();
  const topics = [];
  for (const segment of snapshot.segments) {
    const context = { segmentId: segmentKey(segment), text: '' };
    const curriculum = segment.context ?? snapshot.context;
    const draft = await discover(context, 'draft', root);
    const published = await discover(context, 'published', root);
    const row = { ...curriculum, segment_id: context.segmentId, topic: segment.title,
      explicit_links: segment.asset_mappings.length,
      draft_direct: draft.suggestions.length, draft_remaining: draft.remaining.length,
      published_direct: published.suggestions.length, published_remaining: published.remaining.length,
      draft_empty_reason: draft.empty?.heading ?? null, published_empty_reason: published.empty?.heading ?? null };
    topics.push(row);
    const summary = subjects.get(curriculum.subject) ?? { mapped: new Set<string>(), draft: new Set<string>(),
      published: new Set<string>(), topics: 0, withDraftRecommendations: 0, withPublishedRecommendations: 0 };
    const scope = resolveSubjectScope(snapshot, context, 'draft');
    for (const id of scope?.assetIds ?? []) summary.mapped.add(id);
    for (const [result, ids] of [[draft, summary.draft], [published, summary.published]] as const) {
      for (const asset of [...result.suggestions.map((suggestion) => suggestion.asset), ...result.remaining]) {
        ids.add(asset.asset_id);
      }
    }
    summary.topics++;
    summary.withDraftRecommendations += Number(row.draft_direct > 0);
    summary.withPublishedRecommendations += Number(row.published_direct > 0);
    subjects.set(curriculum.subject, summary);
  }
  const report = { topics, subjects: [...subjects].map(([subject, summary]) => ({
    subject, mapped: summary.mapped.size, draft: summary.draft.size, published: summary.published.size,
    topics: summary.topics, topics_with_draft: summary.withDraftRecommendations,
    topics_without_draft: summary.topics - summary.withDraftRecommendations,
    topics_with_published: summary.withPublishedRecommendations,
    held_draft_asset_ids: [...summary.mapped].filter((id) => !summary.draft.has(id)).sort(),
  })).sort((a, b) => a.subject.localeCompare(b.subject)) };
  const filename = path.join(root, 'reports', 'pre-integration-curriculum-coverage.json');
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, `${JSON.stringify(report, null, 2)}\n`);
  console.table(report.subjects);
  console.log(`Coverage for ${topics.length} topics written to ${filename}`);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
