'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import ModelViewer from './model-viewer';
import { baselineFor, candidateFor, filterAssets, findSegment, isRejected, reviewLabel, segmentKey } from '../lib/catalog';
import type { Asset, AssetVersion, DiscoveryResult, LessonItem, LibraryMode, LibrarySnapshot, ModelEvidence, Recommendation, Verdict } from '../lib/types';

const storageKey = 'airs-asset-library.lesson-selection.v1';
const mb = (bytes: number) => `${(bytes / 1e6).toFixed(2)} MB`;
const label = (value: string) => value.replaceAll('_', ' ');

function Cube({ className = '' }: { className?: string }) {
  return <svg className={className} width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
    <path d="m4 7.5 8 4.5 8-4.5M12 12v9m-4-15 8 4.5" stroke="currentColor" strokeWidth="1.5" />
  </svg>;
}

function AssetCard({ asset, version, selected, recommendation, onSelect }: {
  asset: Asset; version: AssetVersion; selected: boolean; recommendation?: Recommendation; onSelect: () => void;
}) {
  return <button type="button" className={`asset-card ${selected ? 'selected' : ''}`} onClick={onSelect}
    aria-pressed={selected} data-testid={`asset-card-${asset.asset_id}`}>
    <span className="asset-glyph"><Cube /></span>
    <span className="asset-card-content"><span className="asset-card-top"><strong>{asset.title}</strong><span className="arrow">↗</span></span>
      <span className="asset-caption">{asset.asset_id} <span>·</span> {mb(version.bytes)} <span>·</span> {label(version.variant)}</span>
      {recommendation ? <span className="match-reason">{recommendation.reason}</span> :
        <span className="match-reason">{asset.concepts.slice(0, 3).join(' · ') || 'Curriculum tags pending'}</span>}
      <span className="card-tags"><span className="pill">{asset.subject || 'Unassigned subject'}</span>
        {recommendation?.basis === 'mapping' && <span className="pill subtle">{recommendation.mappingStatus === 'approved' ? 'Reviewed match' : 'Draft match'}</span>}
        {recommendation?.basis === 'keywords' && <span className="pill subtle">Keyword match</span>}
        {asset.publishable ? <span className="pill good">Published</span> : <span className="pill warm">Draft</span>}</span>
    </span>
  </button>;
}

function downloadJson(value: unknown, filename: string): void {
  const url = URL.createObjectURL(new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json' }));
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = filename;
  document.body.appendChild(anchor); anchor.click(); anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function post(url: string, body: unknown) {
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status})`);
  return result;
}

export default function AssetWorkbench() {
  const [data, setData] = useState<(Pick<LibrarySnapshot, 'context' | 'segments'> & { subjects: string[] }) | null>(null);
  const [reviewData, setReviewData] = useState<LibrarySnapshot | null>(null);
  const [discovery, setDiscovery] = useState<{ key: string; result?: DiscoveryResult; error?: string } | null>(null);
  const [refreshId, setRefreshId] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [tab, setTab] = useState<'library' | 'review'>('library');
  const [mode, setMode] = useState<LibraryMode>('draft');
  const [segmentId, setSegmentId] = useState<string | null>(null);
  const [topicText, setTopicText] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [search, setSearch] = useState('');
  const [subject, setSubject] = useState('');
  const [variant, setVariant] = useState('');
  const [limit, setLimit] = useState(12);
  const [selectedId, setSelectedId] = useState('');
  const [lessonItems, setLessonItems] = useState<LessonItem[]>([]);
  const [storageReady, setStorageReady] = useState(false);
  const [notice, setNotice] = useState('');
  const [exporting, setExporting] = useState(false);

  const refresh = useCallback(async () => {
    setRefreshing(true); setLoadError('');
    try {
      const response = await fetch(`/api/library?view=${tab === 'review' ? 'review' : 'context'}`, { cache: 'no-store' });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not load the asset library.');
      if (tab === 'review') setReviewData(result);
      else { setData(result); setRefreshId((id) => id + 1); }
    } catch (error) { setLoadError(error instanceof Error ? error.message : 'Could not load the asset library.'); }
    finally { setRefreshing(false); }
  }, [tab]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(storageKey) || '[]');
      if (Array.isArray(value)) setLessonItems(value.filter((row) => row && typeof row.asset_id === 'string' &&
        typeof row.path === 'string' && typeof row.sha256 === 'string' && typeof row.topic_text === 'string' &&
        (row.segment_id === null || typeof row.segment_id === 'string')).slice(0, 100));
    } catch { /* An invalid or unavailable browser store must not prevent library use. */ }
    setStorageReady(true);
  }, []);
  useEffect(() => {
    if (!storageReady) return;
    try { localStorage.setItem(storageKey, JSON.stringify(lessonItems)); }
    catch { setNotice('This browser could not save the lesson plan. Export it before closing the page.'); }
  }, [lessonItems, storageReady]);

  const effectiveSegmentId = segmentId === null && data?.segments.length ? segmentKey(data.segments[0]) : segmentId || null;
  const segment = data ? findSegment(data.segments, effectiveSegmentId) : undefined;
  const context = segment ? segment.context ?? data?.context : undefined;
  const contextQuery = new URLSearchParams({ mode, ...(effectiveSegmentId ? { segment_id: effectiveSegmentId } : { subject }) }).toString();
  const discoveryQuery = `${contextQuery}&topic_text=${encodeURIComponent(effectiveSegmentId ? '' : topicText)}`;
  const discoveryKey = `${refreshId}:${discoveryQuery}`;
  useEffect(() => {
    if (!data || tab !== 'library') return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch(`/api/library?view=discovery&${discoveryQuery}`, { signal: controller.signal });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Discovery is unavailable.');
        if (!controller.signal.aborted) setDiscovery({ key: discoveryKey, result });
      } catch (error) {
        if (!controller.signal.aborted) setDiscovery({ key: discoveryKey, error: error instanceof Error ? error.message : 'Discovery is unavailable.' });
      }
    }, effectiveSegmentId ? 0 : 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [data, tab, discoveryKey, discoveryQuery, effectiveSegmentId]);
  const currentDiscovery = discovery?.key === discoveryKey ? discovery : null;
  const suggestions = currentDiscovery?.result?.suggestions ?? [];
  const remaining = currentDiscovery?.result?.remaining;
  const emptySuggestions = currentDiscovery?.result?.empty;
  const filtered = useMemo(() => filterAssets(remaining ?? [], { search, subject: '', variant }), [remaining, search, variant]);
  const available = [...suggestions.map((item) => item.asset), ...(remaining ?? [])];
  const selected = available.find((asset) => asset.asset_id === selectedId) ??
    (!selectedId && suggestions.length ? suggestions[0].asset : undefined);
  const selectedVersion = selected ? candidateFor(selected) : undefined;
  const variants = [...new Set((remaining ?? []).map((asset) => candidateFor(asset)?.variant).filter((value): value is string => Boolean(value)))].sort();
  const topic = segment?.title || topicText.trim();
  const selectedAlready = selected && lessonItems.some((item) => item.asset_id === selected.asset_id &&
    item.segment_id === effectiveSegmentId && item.topic_text === topic && (effectiveSegmentId || item.subject === subject));
  const canInsert = mode === 'draft' || suggestions.some(({ asset }) => asset.asset_id === selected?.asset_id);

  function resetDiscovery() {
    setSelectedId(''); setSearch(''); setVariant(''); setLimit(12); setNotice('');
  }
  function changeContext(id: string) {
    setSegmentId(id); setShowAll(false); resetDiscovery();
  }
  function addToLesson() {
    if (!selected || !selectedVersion || !topic || selectedAlready || !canInsert) return;
    setLessonItems((previous) => [...previous, { asset_id: selected.asset_id, path: selectedVersion.path,
      sha256: selectedVersion.sha256, segment_id: effectiveSegmentId, topic_text: topic,
      subject: currentDiscovery?.result?.subject ?? undefined }]);
    setNotice(`${selected.title} added to the lesson plan for “${topic}”.`);
  }
  async function exportLesson() {
    setExporting(true); setNotice('');
    try {
      const result = await post('/api/selections', { mode, items: lessonItems });
      downloadJson(result, `airs-lesson-selection-${result.export_id}.json`);
      setNotice(mode === 'draft' ? 'Lesson plan exported for local review. The file identifies all pending approvals.' : 'Published model selection exported.');
    } catch (error) { setNotice(error instanceof Error ? error.message : 'Could not export the lesson plan.'); }
    finally { setExporting(false); }
  }

  return <div className="app-shell">
    <header className="site-header"><div className="brand"><span className="brand-symbol"><Cube /></span><div><strong>AIRS</strong><span>AI READY SCHOOL</span></div></div>
      <nav className="main-nav" aria-label="Workspace"><button type="button" className={tab === 'library' ? 'active' : ''} onClick={() => setTab('library')} data-testid="library-tab">Asset library</button>
        <button type="button" className={tab === 'review' ? 'active' : ''} onClick={() => setTab('review')} data-testid="review-tab">Visual review</button></nav>
      <div className="header-right"><span className="local-label"><i />Local workspace</span><button type="button" className="icon-button" onClick={() => void refresh()} disabled={refreshing} aria-label="Refresh library">↻</button></div>
    </header>
    <main className="main-content">
      <div className="page-heading"><div><div className="eyebrow">TEACHING RESOURCES</div><h1>{tab === 'library' ? '3D Asset Library' : 'Visual review workspace'}</h1>
        <p>{tab === 'library' ? 'Find the right model for the moment you teach.' : 'Inspect each version. Keep the original as your reference.'}</p></div>
        {tab === 'review' && reviewData && <div className="inventory-summary"><span><strong>{reviewData.assets.length}</strong> assets</span><span><strong>{reviewData.segments.length}</strong> topic segments</span></div>}
      </div>
      {loadError && <div className="error-banner" role="alert"><strong>Library unavailable</strong><p>{loadError}</p><button type="button" onClick={() => void refresh()}>Try again</button></div>}
      {!(tab === 'review' ? reviewData : data) && !loadError && <div className="loading-state" role="status"><span className="spinner" />Reading the asset catalog…</div>}
      {notice && <div className="notice" role="status" data-testid="notice"><span>{notice}</span><button type="button" aria-label="Dismiss notification" onClick={() => setNotice('')}>×</button></div>}
      {data && tab === 'library' && <>
        <section className="context-bar" aria-labelledby="context-heading"><div className="context-heading"><div><h2 id="context-heading">Choose the teaching moment</h2><p>{[context?.curriculum, context?.grade && `Grade ${context.grade}`, context?.subject || subject, context?.chapter].filter(Boolean).join(' · ') || 'Choose or describe a topic segment.'}</p></div></div>
          <div className="context-fields"><label>Active topic segment<select value={effectiveSegmentId || ''} onChange={(event) => changeContext(event.target.value)} data-testid="context-select">
            {data.segments.map((row) => <option key={segmentKey(row)} value={segmentKey(row)}>{row.context?.grade ? `Grade ${row.context.grade} · ${row.title}` : row.title}</option>)}
            <option value="">Describe a different topic…</option></select></label>
            <label className="mode-control">Library view<select value={mode} onChange={(event) => { setMode(event.target.value as LibraryMode); resetDiscovery(); }} data-testid="library-mode">
              <option value="draft">Draft workspace</option><option value="published">Published library</option></select></label></div>
          {!effectiveSegmentId && <div className="context-fields"><label>Active subject<select value={subject}
            onChange={(event) => { setSubject(event.target.value); resetDiscovery(); }} data-testid="active-subject">
            <option value="">Choose a subject</option>{data.subjects.map((row) => <option key={row}>{row}</option>)}</select></label>
            <label>Topic description<input value={topicText} onChange={(event) => { setTopicText(event.target.value); setSelectedId(''); }} placeholder="e.g. structure of a neuron" maxLength={2000} data-testid="topic-input" /></label></div>}
        </section>
        {mode === 'draft' && <div className="draft-note"><span className="status-dot" /><span><strong>Draft workspace.</strong> Models are available for local planning and review. Source, scientific and curriculum approvals remain separate.</span></div>}
        <div className="library-grid">
          <section className="model-list" aria-labelledby="suggestions-heading"><div className="section-title"><div><span className="eyebrow">CONTEXTUAL SUGGESTIONS</span><h2 id="suggestions-heading">For this topic segment <span className="count-badge">{suggestions.length}</span></h2></div></div>
            {!currentDiscovery && <p role="status">Finding models for this lesson…</p>}
            {currentDiscovery?.error && <p role="alert">{currentDiscovery.error}</p>}
            {suggestions.length ? <div className="asset-stack" data-testid="suggestions">{suggestions.map((item) => <AssetCard key={item.asset.asset_id} asset={item.asset} version={item.version} recommendation={item}
              selected={selected?.asset_id === item.asset.asset_id} onSelect={() => setSelectedId(item.asset.asset_id)} />)}</div> :
              emptySuggestions && <div className="empty-state" data-testid="suggestions-empty"><Cube /><h3>{emptySuggestions.heading}</h3>
                {emptySuggestions.details.map((detail) => <p key={detail}>{detail}</p>)}</div>}
            <button type="button" className="browse-button" onClick={() => { setShowAll((current) => !current); setLimit(12); }} disabled={!currentDiscovery?.result?.subject} aria-expanded={showAll} data-testid="browse-all">
              <span>{showAll ? 'Hide remaining models' : 'Load rest of the models'}</span><span aria-hidden="true">{showAll ? '−' : '+'}</span></button>
            {showAll && currentDiscovery?.result?.subject && <section className="all-models" aria-labelledby="all-models-heading"><div className="section-title"><h2 id="all-models-heading">{currentDiscovery.result.subject} models <span className="count-badge">{filtered.length}</span></h2></div>
              <div className="filter-controls"><label className="search-label"><span className="sr-only">Search models</span><input type="search" placeholder="Search name, concept or asset ID" value={search} onChange={(event) => { setSearch(event.target.value); setLimit(12); }} data-testid="asset-search" /></label>
                <label><span className="sr-only">Model variant</span><select value={variant} onChange={(event) => { setVariant(event.target.value); setLimit(12); }} data-testid="variant-filter"><option value="">All variants</option>{variants.map((row) => <option key={row} value={row}>{label(row)}</option>)}</select></label></div>
              <div className="asset-stack" data-testid="all-models">{filtered.slice(0, limit).map((asset) => <AssetCard key={asset.asset_id} asset={asset} version={candidateFor(asset)!}
                selected={selected?.asset_id === asset.asset_id} onSelect={() => setSelectedId(asset.asset_id)} />)}</div>
              {!filtered.length && <div className="small-empty">{remaining?.length ? 'No models match these filters.' : 'No remaining eligible models for this subject in this workspace.'}</div>}
              {filtered.length > limit && <button type="button" className="secondary full" onClick={() => setLimit((value) => value + 12)}>Show 12 more</button>}
            </section>}
          </section>
          <section className="preview-panel" aria-labelledby="preview-heading">{selected && selectedVersion ? <>
            <div className="preview-header"><div><div className="eyebrow">MODEL PREVIEW</div><h2 id="preview-heading">{selected.title}</h2><span className="asset-caption">{selected.asset_id} · {label(selectedVersion.variant)} version</span></div><span className={`pill ${selected.publishable ? 'good' : 'warm'}`}>{selected.publishable ? 'Published' : 'Draft'}</span></div>
            <ModelViewer key={`${contextQuery}:${selected.asset_id}:${selectedVersion.path}`} asset={selected} version={selectedVersion} deliveryQuery={contextQuery} />
            <div className="preview-details"><p>{selected.description || 'A curated description has not been added yet.'}</p><div className="concept-tags">{selected.concepts.slice(0, 6).map((concept) => <span key={concept}>{concept}</span>)}</div>
              {selected.educational_limitations && <div className="teaching-note"><strong>Teaching note</strong><p>{selected.educational_limitations}</p></div>}
              <div className="review-status-row"><span><i className="good-dot" />Technical validation passed</span><span>{reviewLabel(selectedVersion)}</span><span>Science: {label(selected.scientific_review)}</span><span>License: {label(selected.license_status)}</span></div>
              <details className="source-details"><summary>Source and attribution</summary><p>{selected.reported_source ? `Reported source: ${selected.reported_source}` : 'Source evidence pending.'}</p><p>{selected.creator ? `Creator: ${selected.creator}` : 'Creator not verified.'}</p><p>{selected.attribution || 'Approved attribution has not been recorded.'}</p></details>
            </div>
            <div className="preview-footer"><div><strong>{topic ? 'Use in this topic segment' : 'Choose a topic before adding'}</strong><span>{topic || 'A model selection should have a teaching context.'}</span></div>
              <button type="button" className="primary" onClick={addToLesson} disabled={!topic || !canInsert || selectedAlready || lessonItems.length >= 100} data-testid="add-to-lesson">{selectedAlready ? 'Added ✓' : 'Add to lesson'}</button></div>
          </> : <div className="preview-empty"><Cube /><h2 id="preview-heading">Model preview</h2><p>Select a model from the active subject to preview it here.</p></div>}</section>
        </div>
        <section className="lesson-plan" aria-labelledby="lesson-plan-heading"><div className="lesson-plan-header"><div><span className="eyebrow">YOUR LESSON PLAN</span><h2 id="lesson-plan-heading">Selected models <span className="count-badge" data-testid="lesson-count">{lessonItems.length}</span></h2></div>
          <button type="button" className="primary" onClick={() => void exportLesson()} disabled={!lessonItems.length || exporting} data-testid="export-selection">{exporting ? 'Exporting…' : 'Export lesson selection'} <span aria-hidden="true">↗</span></button></div>
          {lessonItems.length ? <ul className="lesson-items">{lessonItems.map((item, index) => <li key={JSON.stringify([item.asset_id, item.segment_id, item.topic_text, item.subject])}><span className="lesson-item-icon"><Cube /></span><div><strong>{available.find((a) => a.asset_id === item.asset_id)?.title || item.asset_id}</strong><span>{item.topic_text}</span></div><button type="button" aria-label={`Remove ${item.asset_id} from lesson`} onClick={() => setLessonItems((previous) => previous.filter((_, i) => i !== index))}>×</button></li>)}</ul> : <p className="lesson-empty">Add models to build your selection. Each model stays linked to its topic segment.</p>}
          <p className="integration-note">Selections are saved in this browser. Export creates a version-specific JSON file for the AIRS lesson editor integration.</p>
        </section>
      </>}
      {reviewData && tab === 'review' && <ReviewWorkspace data={reviewData} onSaved={refresh} notify={setNotice} />}
      <footer className="workspace-footer"><span>AIRS · Human First. AI Next.</span><span>Curriculum coverage first. Asset volume second.</span></footer>
    </main>
  </div>;
}

function ReviewWorkspace({ data, onSaved, notify }: { data: LibrarySnapshot; onSaved: () => Promise<void>; notify: (message: string) => void }) {
  const [assetId, setAssetId] = useState(data.assets[0]?.asset_id || '');
  const [versionPath, setVersionPath] = useState('');
  const [baselinePath, setBaselinePath] = useState('');
  const [evidence, setEvidence] = useState<ModelEvidence | null>(null);
  const [baselineEvidence, setBaselineEvidence] = useState<ModelEvidence | null>(null);
  const [reviewer, setReviewer] = useState('');
  const [verdict, setVerdict] = useState<Verdict>('pending');
  const [notes, setNotes] = useState('');
  const [compared, setCompared] = useState(false);
  const [saving, setSaving] = useState(false);
  const asset = data.assets.find((row) => row.asset_id === assetId) || data.assets[0];
  const version = asset?.versions.find((row) => row.path === versionPath) || asset?.versions.find((row) => row.path === asset.delivery_candidate?.path) || asset?.versions[0];
  const baselineChoices = asset && version ? asset.versions.filter((row) => row.path !== version.path && ['raw', 'repaired'].includes(row.variant) && !isRejected(row) && row.file_state === 'current') : [];
  const baseline = baselineChoices.find((row) => row.path === baselinePath) || (asset && version ? baselineFor(asset, version) : undefined);
  const processed = version?.variant !== 'raw';
  const rejected = version ? isRejected(version) : false;
  const currentEvidence = evidence?.path === version?.path && evidence?.sha256 === version?.sha256 ? evidence : null;
  const currentBaselineEvidence = baselineEvidence?.path === baseline?.path && baselineEvidence?.sha256 === baseline?.sha256 ? baselineEvidence : null;

  useEffect(() => { try { setReviewer(localStorage.getItem('airs-asset-library.reviewer') || ''); } catch {} }, []);
  useEffect(() => { setEvidence(null); setBaselineEvidence(null); setVerdict('pending'); setNotes(''); setCompared(false); }, [version?.path, version?.sha256]);
  useEffect(() => { setBaselineEvidence(null); setCompared(false); }, [baseline?.path, baseline?.sha256]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!asset || !version || !currentEvidence) return;
    if (verdict === 'pass' && processed && (!compared || currentBaselineEvidence?.loadStatus !== 'rendered')) {
      notify('Load the baseline and confirm the visual comparison before passing a processed version.'); return;
    }
    setSaving(true);
    try {
      await post('/api/reviews', { ...currentEvidence, id: asset.asset_id, reviewer, visualVerdict: verdict, notes,
        userAgent: navigator.userAgent,
        ...(verdict === 'pass' && processed && baseline ? { baseline: { path: baseline.path, sha256: baseline.sha256, visualVerdict: 'pass' } } : {}) });
      try { localStorage.setItem('airs-asset-library.reviewer', reviewer.trim()); } catch {}
      await onSaved();
      notify(`Saved ${verdict} review for ${asset.title} / ${version.variant}. It applies only to these exact model bytes.`);
    } catch (error) { notify(error instanceof Error ? error.message : 'The review could not be saved.'); }
    finally { setSaving(false); }
  }

  if (!asset || !version) return <div className="empty-state"><h2>No model versions to review</h2><p>Add models and run ingestion to create the review queue.</p></div>;
  return <div className="review-layout"><aside className="review-sidebar"><section className="panel"><div className="eyebrow">REVIEW QUEUE</div><h2>Select a model version</h2>
      <label>Asset<select value={asset.asset_id} onChange={(event) => { setAssetId(event.target.value); setVersionPath(''); setBaselinePath(''); }} data-testid="review-asset">{data.assets.map((row) => <option key={row.asset_id} value={row.asset_id}>{row.title}</option>)}</select></label>
      <label>Version<select value={version.path} onChange={(event) => { setVersionPath(event.target.value); setBaselinePath(''); }} data-testid="review-version">{asset.versions.map((row) => <option key={row.path} value={row.path}>{label(row.variant)} · {mb(row.bytes)}{isRejected(row) ? ' · Rejected' : ''}{row.path === asset.delivery_candidate?.path ? ' · Candidate' : ''}</option>)}</select></label>
      <div className="version-status"><span className="field-caption">Technical result</span><strong className={version.technical_validation.status === 'passed' ? 'status-ready' : 'status-error'}>{label(version.technical_validation.status)}</strong><span className="field-caption">Visual result</span><strong>{reviewLabel(version)}</strong></div>
      {rejected && <div className="inline-warning"><strong>This version is rejected.</strong><p>{version.curated_review?.notes || 'Keep it for comparison. A corrected file needs a new review.'}</p></div>}
      {version.technical_validation.extension_validation_limited && <p className="muted">Compressed data requires a successful browser decode as part of this review.</p>}
      {processed && <label>Comparison baseline<select value={baseline?.path || ''} onChange={(event) => setBaselinePath(event.target.value)} data-testid="review-baseline">{!baselineChoices.length && <option value="">No baseline available</option>}{baselineChoices.map((row) => <option key={row.path} value={row.path}>{label(row.variant)} · {mb(row.bytes)}</option>)}</select></label>}
      <details className="file-details"><summary>File identity</summary><p className="mono">{version.path}</p><p className="mono">SHA-256: {version.sha256}</p></details>
    </section><section className="panel review-guide"><h3>What to inspect</h3><ol><li>Rotate through several angles. Check for missing or stretched parts.</li><li>Inspect materials, surfaces, labels and orientation.</li><li>Compare processed models with their baseline.</li><li>Check that zoom and movement feel usable on this device.</li></ol><p>This records visual suitability. Scientific accuracy and source permissions need their own review.</p></section></aside>
    <section className="review-main"><div className="review-model-heading"><div><h2>{asset.title}</h2><p>{label(version.variant)} version · {reviewLabel(version)}</p></div><span className="pill subtle">{asset.asset_id}</span></div>
      <div className={processed && baseline ? 'comparison-grid' : 'single-review'}>
        <ModelViewer key={`review:${version.path}:${version.sha256}`} asset={asset} version={version} title={`Selected · ${label(version.variant)}`} compact={Boolean(processed && baseline)} onEvidence={setEvidence} />
        {processed && baseline && <ModelViewer key={`baseline:${baseline.path}:${baseline.sha256}`} asset={asset} version={baseline} title={`Baseline · ${label(baseline.variant)}`} compact onEvidence={setBaselineEvidence} />}
      </div>
      {processed && baseline && baseline.technical_validation.status !== 'passed' && <p className="inline-warning">The baseline has a technical validation issue. It can still be a visual reference; a visual pass does not clear its technical failure.</p>}
      <form className="review-form" onSubmit={(event) => void save(event)}><div className="section-title"><div><span className="eyebrow">REVIEW RECORD</span><h2>Record your decision</h2></div><span className="pill subtle">Bound to this file</span></div>
        <div className="review-form-fields"><label>Reviewer name<input required maxLength={160} value={reviewer} onChange={(event) => setReviewer(event.target.value)} placeholder="Your name" data-testid="reviewer" /></label>
          <label>Visual result<select value={verdict} onChange={(event) => setVerdict(event.target.value as Verdict)} data-testid="review-verdict"><option value="pending">Choose a result…</option><option value="pass" disabled={rejected || currentEvidence?.loadStatus !== 'rendered'}>Pass — appearance and controls acceptable</option><option value="review">Needs review — an issue remains</option><option value="fail">Fail — distorted or unusable</option></select></label></div>
        <label>Review notes<textarea value={notes} onChange={(event) => setNotes(event.target.value)} maxLength={4000} rows={3} placeholder="Describe missing parts, shading, performance, or the comparison you checked." data-testid="review-notes" /></label>
        {processed && <label className="checkbox-label"><input type="checkbox" checked={compared} onChange={(event) => setCompared(event.target.checked)} disabled={currentEvidence?.loadStatus !== 'rendered' || currentBaselineEvidence?.loadStatus !== 'rendered'} data-testid="baseline-confirm" /><span>I compared the shape, parts, materials and orientation with the displayed baseline.</span></label>}
        <div className="review-form-footer"><p>Saving preserves the previous report and records this file’s checksum.</p><button type="submit" className="primary" disabled={saving || !currentEvidence || verdict === 'pending' || version.file_state !== 'current'} data-testid="save-review">{saving ? 'Saving…' : 'Save visual review'}</button></div>
      </form>
    </section>
  </div>;
}
