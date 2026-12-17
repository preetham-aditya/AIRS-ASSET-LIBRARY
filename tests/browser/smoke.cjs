/* Real UI checks in a disposable copy. Never records approvals in the real project. */
'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '../..');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function main() {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'airs-browser-test-'));
  const fixture = path.join(temporary, 'library');
  await fs.mkdir(fixture);
  const config = JSON.parse(await fs.readFile(path.join(root, 'airs.config.json'), 'utf8'));
  for (const folder of ['assets', 'metadata', 'reports']) await fs.cp(path.join(root, folder), path.join(fixture, folder), { recursive: true });
  await fs.copyFile(path.join(root, 'airs.config.json'), path.join(fixture, 'airs.config.json'));
  const reviewBefore = hash(await fs.readFile(path.join(root, config.browser_qa_report)));
  const port = Number(process.env.AIRS_QA_PORT || 3187);
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [path.join(root, 'apps/web/node_modules/next/dist/bin/next'), 'start', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: path.join(root, 'apps/web'), env: { ...process.env, AIRS_LIBRARY_ROOT: fixture, NEXT_TELEMETRY_DISABLED: '1' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = '', browser, page;
  server.stdout.on('data', data => { logs = (logs + data).slice(-12000); });
  server.stderr.on('data', data => { logs = (logs + data).slice(-12000); });
  const report = { schema_version: 1, generated_at: new Date().toISOString(),
    scope: 'Automated UI, rendering and workflow checks in a disposable project copy. No human visual/scientific approval or target-device performance claim.', checks: [], rendered_versions: [], console_errors: [] };
  const pass = name => { report.checks.push({ name, status: 'passed' }); console.log('PASS ' + name); };
  try {
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      if (server.exitCode !== null) throw new Error('Server stopped: ' + logs);
      try { if ((await fetch(base + '/api/library')).ok) { ready = true; break; } } catch {}
      await delay(100);
    }
    if (!ready) throw new Error('Server did not become ready: ' + logs);
    const snapshot = await (await fetch(base + '/api/library?view=review')).json();
    const contextIndex = await (await fetch(base + '/api/library')).json();
    assert.equal(contextIndex.assets, undefined);
    assert(contextIndex.segments.every(row => row.asset_mappings.length === 0));
    const eligible = snapshot.assets.filter(asset => asset.versions.some(v => v.path === asset.delivery_candidate?.path &&
      v.sha256 === asset.delivery_candidate.sha256 && v.variant === asset.delivery_candidate.variant &&
      v.technical_validation.status === 'passed' && v.technical_validation.evidence_verified === true &&
      v.file_state === 'current' && !v.inspection_errors.length && !v.external_resource_uris.length &&
      !['rejected', 'fail', 'failed'].includes(v.browser_qa.visual_verdict)));
    assert(eligible.length > 0, 'No selected models to exercise');
    const segment = snapshot.segments.find(s => s.asset_mappings.some(m => eligible.some(a => a.asset_id === m.asset_id)));
    assert(segment, 'At least one draft mapped topic is needed for this browser test');
    const segmentId = segment.airs_segment_id || segment.draft_segment_id;
    const contextFor = row => row.context || snapshot.context;
    const expectedInventory = row => {
      const { curriculum, subject } = contextFor(row);
      const mapped = new Set(snapshot.segments.filter(other => {
        const context = contextFor(other);
        return context.curriculum === curriculum && context.subject === subject;
      }).flatMap(other => other.asset_mappings.map(link => link.asset_id)));
      const direct = new Set(row.asset_mappings.map(link => link.asset_id));
      return eligible.filter(asset => mapped.has(asset.asset_id) && !direct.has(asset.asset_id));
    };
    let launch = { headless: true };
    // The optional package is a CI-only runtime choice, not an application dependency.
    if (process.env.AIRS_QA_CHROMIUM_PACKAGE) {
      const imported = require(process.env.AIRS_QA_CHROMIUM_PACKAGE);
      const packaged = imported.default || imported;
      const unsafeTestDefaults = new Set(['--disable-web-security', '--allow-running-insecure-content', '--disable-site-isolation-trials']);
      launch = { ...launch, executablePath: await packaged.executablePath(),
        args: packaged.args.filter(arg => !unsafeTestDefaults.has(arg)) };
      report.browser_runtime = 'packaged Chromium with software rendering';
    } else if (process.env.AIRS_QA_BROWSER) {
      launch.executablePath = process.env.AIRS_QA_BROWSER;
    }
    browser = await chromium.launch(launch);
    report.browser_version = browser.version();
    page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const waitForModel = (version, scope = page) => scope.locator(`[data-testid="model-status"][data-model-sha256="${version.sha256}"]`)
      .filter({ hasText: 'Model ready' }).waitFor({ timeout: 60000 });
    page.on('pageerror', error => report.console_errors.push(error.message));
    await page.goto(base, { waitUntil: 'networkidle' });
    await page.getByTestId('context-select').selectOption(segmentId);
    const expected = segment.asset_mappings.filter(m => eligible.some(a => a.asset_id === m.asset_id));
    await page.getByTestId('suggestions').waitFor();
    assert.equal(await page.getByTestId('suggestions').locator('[data-testid^="asset-card-"]').count(), expected.length);
    const first = await page.getByTestId('suggestions').locator('[data-testid^="asset-card-"]').first().getAttribute('data-testid');
    assert(expected.some(m => m.relevance === 'primary' && first === `asset-card-${m.asset_id}`));
    pass('Active segment mappings and primary-first ranking');
    const initialId = first.slice('asset-card-'.length);
    const initialAsset = eligible.find(a => a.asset_id === initialId);
    const initialVersion = initialAsset.versions.find(v => v.path === initialAsset.delivery_candidate.path);
    await waitForModel(initialVersion);
    await page.getByRole('button', { name: 'Rotate Interactive preview left', exact: true }).click();
    await page.getByRole('button', { name: 'Zoom Interactive preview in', exact: true }).click();
    await page.getByRole('button', { name: 'Reset view', exact: true }).click();
    pass('Selected model renders and camera controls respond');
    await page.getByTestId('add-to-lesson').click();
    assert.equal(await page.getByTestId('lesson-count').innerText(), '1');
    const responsePromise = page.waitForResponse(response => response.url().endsWith('/api/selections') && response.request().method() === 'POST');
    await page.getByTestId('export-selection').click();
    const exportedResponse = await responsePromise;
    const exported = await exportedResponse.json();
    assert.equal(exportedResponse.status(), 200, JSON.stringify({ response: exported,
      origin: exportedResponse.request().headers().origin,
      fetch_site: exportedResponse.request().headers()['sec-fetch-site'],
      content_type: exportedResponse.request().headers()['content-type'] }));
    assert.equal(exported.publication_authorized, false);
    assert.equal(exported.items[0].asset_id, initialId);
    assert.equal(exported.items[0].sha256, initialVersion.sha256);
    assert.equal(exported.items[0].draft_segment_id, segment.draft_segment_id);
    pass('Lesson insertion/export preserves topic, version and draft status');
    const otherContext = snapshot.segments.find(row => row.context && row.draft_segment_id !== segment.draft_segment_id &&
      row.asset_mappings.some(mapping => eligible.some(asset => asset.asset_id === mapping.asset_id)));
    if (otherContext) {
      await page.getByTestId('context-select').selectOption(otherContext.airs_segment_id || otherContext.draft_segment_id);
      await page.getByTestId('suggestions').waitFor();
      assert.match(await page.locator('.context-heading p').innerText(), new RegExp(`Grade ${otherContext.context.grade}`));
      const contextIds = otherContext.asset_mappings.filter(mapping => eligible.some(asset => asset.asset_id === mapping.asset_id))
        .map(mapping => `asset-card-${mapping.asset_id}`).sort();
      const shownIds = await page.getByTestId('suggestions').locator('[data-testid^="asset-card-"]')
        .evaluateAll(cards => cards.map(card => card.dataset.testid).sort());
      assert.deepEqual(shownIds, contextIds);
      pass('Changing curriculum context shows only eligible models mapped to the active segment');
    }
    const browseContext = snapshot.segments.reduce((best, row) =>
      expectedInventory(row).length > expectedInventory(best).length ? row : best, segment);
    await page.getByTestId('context-select').selectOption(browseContext.airs_segment_id || browseContext.draft_segment_id);
    const scoped = expectedInventory(browseContext);
    assert(scoped.length, 'At least one remaining subject model is needed for this browser test');
    await page.getByTestId('browse-all').click();
    const cards = page.getByTestId('all-models').locator('[data-testid^="asset-card-"]');
    const more = page.getByRole('button', { name: 'Show 12 more', exact: true });
    assert.equal(await cards.count(), Math.min(12, scoped.length));
    for (let count = 12; count < scoped.length; count += 12) await more.click();
    const allIds = await cards.evaluateAll(rows => rows.map(row => row.dataset.testid).sort());
    assert.deepEqual(allIds, scoped.map(asset => `asset-card-${asset.asset_id}`).sort());
    const searchAsset = scoped.at(-1);
    const variant = searchAsset.delivery_candidate.variant;
    await page.getByTestId('variant-filter').selectOption(variant);
    assert.equal(await cards.count(), Math.min(12, scoped.filter(asset => asset.delivery_candidate.variant === variant).length));
    await page.getByTestId('variant-filter').selectOption('');
    const unrelated = eligible.find(asset => !scoped.includes(asset) &&
      !browseContext.asset_mappings.some(link => link.asset_id === asset.asset_id));
    assert(unrelated, 'A different subject is needed for the search isolation test');
    await page.getByTestId('asset-search').fill(unrelated.asset_id);
    assert.equal(await cards.count(), 0);
    await page.getByTestId('asset-search').fill(searchAsset.asset_id);
    assert.equal(await page.getByTestId('all-models').locator('[data-testid^="asset-card-"]').count(), 1);
    await page.getByTestId('all-models').getByTestId(`asset-card-${searchAsset.asset_id}`).click();
    await waitForModel(searchAsset.versions.find(v => v.path === searchAsset.delivery_candidate.path));
    pass('Subject-scoped remaining models exclude direct matches and preserve scope through pagination, variant and search');
    await page.getByTestId('context-select').selectOption('');
    await page.getByTestId('suggestions-empty').filter({ hasText: 'Choose a valid subject' }).waitFor();
    assert.equal(await page.getByTestId('browse-all').isDisabled(), true);
    assert.equal(await page.getByTestId('model-status').count(), 0);
    const subject = contextFor(browseContext).subject;
    await page.getByTestId('active-subject').selectOption(subject);
    await page.getByTestId('topic-input').fill(unrelated.title);
    await page.getByTestId('browse-all').click();
    assert.equal(await page.getByTestId('suggestions').getByTestId(`asset-card-${unrelated.asset_id}`).count(), 0);
    assert.equal(await page.getByTestId('all-models').getByTestId(`asset-card-${unrelated.asset_id}`).count(), 0);
    assert.equal(await page.getByTestId('asset-search').inputValue(), '');
    pass('Custom subject selection clears previous search and preview and prevents keyword leakage');
    const differentContext = snapshot.segments.find(row => contextFor(row).subject !== subject &&
      !row.asset_mappings.some(link => link.asset_id === searchAsset.asset_id) &&
      !expectedInventory(row).includes(searchAsset));
    assert(differentContext, 'A subject without the previous preview asset is needed for the stale-response test');
    let respond;
    let requested;
    const started = new Promise(resolve => { requested = resolve; });
    const delayed = new Promise(resolve => { respond = resolve; });
    const intercept = async route => {
      requested();
      await delayed;
      await route.fulfill({ json: { subject, suggestions: [{ asset: searchAsset }], remaining: [] } }).catch(() => {});
    };
    const oldRequest = url => url.pathname === '/api/library' && url.searchParams.get('topic_text') === 'delayed topic';
    await page.route(oldRequest, intercept);
    await page.getByTestId('topic-input').fill('delayed topic');
    await started;
    await page.getByTestId('context-select').selectOption(differentContext.airs_segment_id || differentContext.draft_segment_id);
    await page.getByTestId('browse-all').click();
    respond();
    await page.unroute(oldRequest, intercept);
    assert.equal(await page.getByTestId('all-models').getByTestId(`asset-card-${searchAsset.asset_id}`).count(), 0);
    pass('A stale request from the previous subject cannot restore a previous preview or inventory');
    const gap = snapshot.segments.find(s => s.asset_mappings.length === 0);
    if (gap) {
      await page.getByTestId('context-select').selectOption(gap.airs_segment_id || gap.draft_segment_id);
      await page.getByTestId('suggestions-empty').waitFor();
      assert.equal(await page.getByTestId('suggestions').count(), 0);
      pass('Unmapped topic remains an explicit coverage gap');
    }
    await page.getByTestId('library-mode').selectOption('published');
    await page.getByTestId('suggestions-empty').waitFor();
    if (await page.getByTestId('browse-all').getAttribute('aria-expanded') === 'true') await page.getByTestId('browse-all').click();
    await page.getByTestId('browse-all').click();
    assert.equal(await page.getByTestId('all-models').locator(`[data-testid="asset-card-${searchAsset.asset_id}"]`).count(), 0);
    pass('Unapproved models excluded from the published view');
    await page.getByTestId('review-tab').click();
    for (const asset of snapshot.assets) {
      await page.getByTestId('review-asset').selectOption(asset.asset_id);
      for (const version of asset.versions) {
        await page.getByTestId('review-version').selectOption(version.path);
        const viewer = page.locator('.review-main .model-viewer').first();
        await waitForModel(version, viewer);
        const canvas = viewer.getByTestId('model-canvas').locator('canvas');
        assert.equal(await canvas.count(), 1);
        const dimensions = await canvas.evaluate(element => ({ width: element.width, height: element.height }));
        assert(dimensions.width > 10 && dimensions.height > 10);
        report.rendered_versions.push({ asset_id: asset.asset_id, path: version.path, sha256: version.sha256, load_status: 'rendered', ...dimensions });
        const baseline = page.getByTestId('review-baseline');
        if (await baseline.count() && await baseline.inputValue()) {
          const baselinePath = await baseline.inputValue();
          const reference = asset.versions.find(row => row.path === baselinePath);
          if (reference) {
            await waitForModel(reference, page.locator('.comparison-grid .model-viewer').nth(1));
            report.rendered_versions.at(-1).comparison_baseline = reference.path;
          }
        }
        const curated = version.curated_review?.visual_review;
        if ((typeof curated === 'object' ? curated?.status : curated) === 'rejected') {
          // Inspect the native option property (the locator control-state helper
          // is not reliable for option elements in every Chromium runtime).
          assert.equal(await page.getByTestId('review-verdict').locator('option[value="pass"]').evaluate(option => option.disabled), true);
        }
      }
    }
    pass('Every catalog version decodes in WebGL; rejected variants cannot be passed');
    assert(snapshot.assets.every(asset => asset.versions.length < 2) ||
      report.rendered_versions.some(version => version.comparison_baseline));
    const rawAsset = eligible.find(a => a.versions.find(v => v.path === a.delivery_candidate.path)?.variant === 'raw');
    if (rawAsset) {
      await page.getByTestId('review-asset').selectOption(rawAsset.asset_id);
      await page.getByTestId('review-version').selectOption(rawAsset.delivery_candidate.path);
      await waitForModel(rawAsset.versions.find(v => v.path === rawAsset.delivery_candidate.path));
      await page.getByTestId('reviewer').fill('Automated test in disposable fixture');
      await page.getByTestId('review-verdict').selectOption('review');
      await page.getByTestId('review-notes').fill('Persistence test only. This is not a human visual approval.');
      const savedResponse = page.waitForResponse(response => response.url().endsWith('/api/reviews') && response.request().method() === 'POST');
      await page.getByTestId('save-review').click();
      assert.equal((await savedResponse).status(), 200);
      const persisted = JSON.parse(await fs.readFile(path.join(fixture, config.browser_qa_report), 'utf8'));
      const record = persisted.records.find(row => row.id === rawAsset.asset_id && row.path === rawAsset.delivery_candidate.path);
      assert.equal(record.sha256, rawAsset.versions.find(v => v.path === rawAsset.delivery_candidate.path).sha256);
      assert.equal(record.visualVerdict, 'review');
      assert.equal(hash(await fs.readFile(path.join(root, config.browser_qa_report))), reviewBefore);
      pass('Review save persists exact hash in fixture and leaves real reviews unchanged');
    }
    const crossSite = await fetch(base + '/api/reviews', { method: 'POST', headers: { origin: 'https://outside.invalid', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(crossSite.status, 403);
    const badModel = await fetch(base + '/api/model?' + new URLSearchParams({ mode: 'draft', segment_id: segmentId,
      asset_id: initialId, path: '../README.md', sha256: '0'.repeat(64) }));
    assert.equal(badModel.status, 404);
    pass('Live API rejects cross-origin mutation and unknown model paths');
    await page.getByTestId('library-tab').click();
    await page.setViewportSize({ width: 390, height: 844 });
    const mobile = await page.evaluate(() => ({ viewport: window.innerWidth, document: document.documentElement.scrollWidth }));
    assert(mobile.document <= mobile.viewport + 1, `Mobile page overflows: ${JSON.stringify(mobile)}`);
    assert.equal(report.console_errors.length, 0, report.console_errors.join('\n'));
    pass('Mobile layout fits viewport and no uncaught browser errors');
    const catalogFile = path.join(fixture, config.generated_catalog);
    const generated = await fs.readFile(catalogFile, 'utf8');
    const tampered = JSON.parse(generated);
    tampered.assets.find(asset => asset.asset_id === initialId).delivery_candidate.sha256 = '0'.repeat(64);
    await fs.writeFile(catalogFile, JSON.stringify(tampered));
    try {
      const request = await fetch(base + '/api/selections', { method: 'POST',
        headers: { origin: base, 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'draft', items: [{ asset_id: initialId, path: initialVersion.path,
          sha256: initialVersion.sha256, segment_id: segmentId }] }) });
      assert.equal(request.status, 409);
      assert.match((await request.json()).error, /checksum/);
    } finally { await fs.writeFile(catalogFile, generated); }
    pass('Live Draft export rejects a mismatched selected-pointer checksum');
    report.status = 'passed';
    if (process.env.AIRS_QA_SCREENSHOT) {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.getByTestId('library-mode').selectOption('draft');
      await page.getByTestId('context-select').selectOption(segmentId);
      await waitForModel(initialVersion);
      await page.screenshot({ path: process.env.AIRS_QA_SCREENSHOT, fullPage: true });
    }
  } catch (error) {
    report.status = 'failed'; report.error = error.message; console.error(error);
    if (page && process.env.AIRS_QA_SCREENSHOT) {
      await page.screenshot({ path: process.env.AIRS_QA_SCREENSHOT, fullPage: true }).catch(() => {});
      report.page_excerpt = (await page.locator('body').innerText().catch(() => '')).slice(-5000);
    }
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    server.kill('SIGTERM');
    if (server.exitCode === null) await Promise.race([once(server, 'exit'), delay(3000).then(() => server.kill('SIGKILL'))]);
    await fs.rm(temporary, { recursive: true, force: true });
    await fs.mkdir(path.join(root, 'reports/verification'), { recursive: true });
    await fs.writeFile(path.join(root, 'reports/verification/browser-smoke.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ status: report.status, checks: report.checks.length, rendered_versions: report.rendered_versions.length, errors: report.console_errors, error: report.error }));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
