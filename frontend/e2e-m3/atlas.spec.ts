import { expect, test, type Page } from '@playwright/test';

const a = '1'.repeat(40),
  b = '2'.repeat(40);
const before = { path: 'core/scene.cpp', line: 2, column: 12, sha256: 'a'.repeat(64) };
const after = { ...before, path: 'src/scene.cpp', column: 25, sha256: 'b'.repeat(64) };
const fact = { profiles: ['CPU'], before, after, change: 'modified' };
const nodes = ['buildScene', 'trace', 'trace'].map((name, i) => ({
  ...fact,
  name,
  kind: 'function',
  id: 'n' + i,
  count: 1,
  expandable: false,
  signature: i === 2 ? 'trace(double)' : '',
  after: i === 2 ? { ...after, path: 'test/scene.cpp' } : after,
}));
const edge = {
  ...fact,
  source: 'n0',
  target: 'n1',
  kind: 'direct',
  before_count: 2,
  after_count: 1,
  added_profiles: [],
  removed_profiles: [],
};
const regions = ['输入解析', '几何建模', '粒子输运', '材料定义', '数据处理', '计数与分析'].map((name, i) => ({
  ...fact,
  name,
  kind: 'module',
  id: 'm' + i,
  count: i + 5,
  expandable: true,
  change: ['unchanged', 'modified', 'added', 'removed', 'moved', 'unchanged'][i],
}));
const edges = [
  [0, 1],
  [1, 2],
  [3, 4],
  [4, 5],
  [1, 4],
].map(([x, y]) => ({ ...edge, source: 'm' + x, target: 'm' + y, change: 'unchanged' }));
async function mock(page: Page, matrix = false) {
  const profiles = Array.from({ length: matrix ? 40 : 1 }, (_, i) => ({
    name: i === 39 ? 'last-' + 'configuration'.repeat(12) : i ? 'CPU-config-' + i : 'CPU',
    done: 8,
    total: 8,
    state: 'ready',
    ...(matrix && (i === 1 ? { conflicts: 1 } : { conflicts: i === 0 ? 3 : 2, context_variants: 2 })),
  }));
  const flags = { sameFile: false, instances: false, deny: false, missing: false, mismatch: false, reindexed: false };
  await page.route('**/api/atlas?*', async (route) => {
    const p = new URL(route.request().url()).searchParams;
    const sha = p.get('b'),
      op = p.get('op'),
      base = p.get('a');
    const meta = { project: '7', a: base, b: sha };
    const error = (code: string) => route.fulfill({ status: 404, json: { error: { code, side: 'b' } } });
    if (flags.deny) return error('not_found');
    if (flags.missing && sha !== a) return error('atlas_missing_side');
    if (op === 'versions')
      return route.fulfill({
        json: {
          project: '7',
          name: '模拟项目',
          versions: [
            {
              sha: sha || b,
              parents: sha === a ? [] : [a],
              refs: sha === a ? ['stable'] : ['main'],
              subject: '合成测试',
              profiles,
            },
          ],
          more: false,
          total: 1,
        },
      });
    if (op === 'source')
      return route.fulfill({
        json: {
          ...meta,
          path: p.get('path'),
          start: 1,
          text: flags.sameFile || sha === a ? '// A\ntrace(0);' : '// B\ntrace(1);',
          sha256: flags.mismatch ? 'other' : flags.sameFile || sha === a ? before.sha256 : after.sha256,
          total_lines: 2,
        },
      });
    if (op === 'sites')
      return route.fulfill({
        json: {
          ...meta,
          total: 3,
          items: [
            { ...before, side: 'a', profile: 'CPU' },
            { ...before, column: 25, side: 'a', profile: 'CPU' },
            { ...after, side: 'b', profile: 'CPU' },
          ],
        },
      });
    if (op === 'overview' && p.get('focus') === 'n0') return error('symbol_not_found');
    const overview = op === 'overview' && !p.has('focus');
    const rows = overview ? regions : op === 'paths' ? nodes.slice(0, 2) : op === 'impact'
      ? nodes.map((node, i) => ({ ...node, distance: i, impact_paths: [{
        side: 'b', profile: 'CPU', distance: i, trail: [p.get('view') === 'source' ? 'm0' : 'm' + i],
        toward: i ? 'n' + (i - 1) : undefined,
      }] })) : nodes;
    const body = {
      ...meta,
      nodes: rows,
      edges: overview ? edges : [edge],
      total: rows.length,
      profiles: ['CPU'],
      partial: false,
      more: false,
      warnings: [],
      ...(op === 'paths' ? { path: ['n0', 'n1'], path_profiles: ['CPU'] } : {}),
    };
    if (flags.sameFile && op === 'neighbors') {
      const reasons = [['compiled'], ['relations'], ['relations', 'compiled']];
      const items = rows.map((row, i) => ({ ...row, after: before, change_evidence: reasons[i] }));
      return route.fulfill({ json: { ...body, nodes: items } });
    }
    if (flags.instances) {
      const leaves = ['cpu', 'gpu'].map((unit, i) => ({
        ...nodes[1],
        id: 'n' + i,
        unit: 'lib/' + unit + '/run.cpp',
        signature: 'trace(double)',
      }));
      const items = overview ? [{ ...regions[0], kind: 'instances', name: 'trace', count: 2 }] : leaves;
      return route.fulfill({ json: { ...body, nodes: items, edges: overview ? [] : [edge], total: items.length } });
    }
    if (matrix) {
      const offset = Number(p.get('offset'));
      const profile = p.get('profile');
      const selected = profiles.filter((v) => !profile || profile === v.name).map((v) => v.name);
      const warnings = [
        ...selected.filter((v) => v !== 'CPU-config-1').map((v) => v + ':context_variants'),
        ...selected.filter((v) => v === 'CPU' || v === 'CPU-config-1').map((v) => v + ':conflicting_definitions'),
        'CPU:selection_changed',
        'coverage_missing',
      ];
      const definitions =
        op === 'neighbors' && p.get('focus') === 'n0'
          ? {
              a: [],
              b: selected.flatMap((name) =>
                [0, 1].map((i) => ({
                  ...after,
                  profile: name,
                  units: i + 1,
                  example: 'src/case-' + i + '.cpp',
                  variant: '12fee' + i,
                })),
              ),
            }
          : undefined;
      const part = overview ? regions.slice(offset, offset + (offset ? 1 : 2)) : rows;
      const map = overview && p.get('edges') === 'map';
      return route.fulfill({
        json: {
          ...body,
          profiles: selected,
          partial: true,
          warnings,
          definitions,
          nodes: part.map((row) => ({
            ...row,
            profiles: map ? null : selected,
            conflict: row.kind === 'module' || row.id === 'n0',
            context_variant: row.id === 'n0' && profile !== 'CPU-config-1' ? true : undefined,
          })),
          more: map ? offset < rows.length : offset + part.length < rows.length,
          ...(map && {
            snapshots: [flags.reindexed && offset ? 'new-index' : 'same-index'],
            common_profiles: selected,
            next_offset: offset + part.length,
            edges: part.length ? [] : edges.map((link) => ({ ...link, profiles: null })),
          }),
        },
      });
    }
    return route.fulfill({ json: body });
  });
  return flags;
}
function tools(page: Page) {
  const btn = (name: string) => page.getByRole('button', { name, exact: true }).first();
  const shot = async (name: string) => {
    if (process.env.ATLAS_SHOTS) await page.screenshot({ path: process.env.ATLAS_SHOTS + '/' + name + '.png' });
  };
  async function search(name: string) {
    await page.getByRole('searchbox').fill(name);
    await btn('查找').click();
    await page.locator('aside .row').filter({ hasText: name }).first().click();
  }
  return { btn, shot, search };
}
for (const [width, height] of [
  [1280, 780],
  [390, 844],
  [844, 390],
]) {
  test('map and evidence ' + width, async ({ page }) => {
    const flags = await mock(page);
    const { btn, shot, search } = tools(page);
    await page.setViewportSize({ width, height });
    await page.goto('/?atlas=1&a=' + a + '&b=' + b);
    await tools(page).btn('关系图').click();
    await expect(page.locator('.tile')).toHaveCount(6);
    await btn('看全图').click();
    await shot('overview-' + width);
    const canvas = page.locator('.react-flow__viewport');
    await btn('放大').click();
    const view = await canvas.getAttribute('style');
    await btn('A').click();
    await expect(page.locator('.tile.added')).toHaveCount(0);
    await btn('叠加').click();
    expect(await canvas.getAttribute('style')).toBe(view);
    await btn('切换主题').click();
    await btn('列表').click();
    await page.locator('aside .row').first().click();
    await btn('展开 · 5 个符号').click();
    await expect(page.locator('.tile')).toHaveCount(3);
    await btn('上一级').click();
    await expect(btn('展开 · 5 个符号')).toBeVisible();
    await btn(width <= 850 ? '收起证据' : '关闭侧栏').click();
    await expect.poll(() => canvas.getAttribute('style')).toBe(view);
    await expect(page.locator('.tile')).toHaveCount(6);
    await btn('搜索').click();
    await search('buildScene');
    await page.locator('aside .row').filter({ hasText: '→ trace' }).click();
    await expect(page.locator('aside').getByText('core/scene.cpp:2:25')).toBeVisible();
    await shot('sites-' + width);
    await btn('源码 Diff').click();
    await expect(page.locator('.monaco-diff-editor')).toBeVisible();
    await shot('diff-' + width);
    await page.keyboard.press('Escape');
    await expect(btn('源码 Diff')).toBeFocused();
    await btn('A').click();
    await expect(btn('源码 Diff')).toBeVisible();
    await btn('叠加').click();
    flags.mismatch = true;
    await page.locator('aside .row').filter({ hasText: 'core/scene.cpp:2:25' }).click();
    await expect(page.getByText(/源码与位置不匹配/).first()).toBeVisible();
    await expect(page.locator('.monaco-editor')).toHaveCount(0);
    await btn('关闭').click();
    await btn(width <= 850 ? '收起证据' : '关闭侧栏').click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  });
}
test('inspect neighbors and impact without losing the current graph or call focus', async ({ page }) => {
  await mock(page);
  const { btn } = tools(page);
  await page.goto('/?atlas=1&a=' + a + '&b=' + b + '&focus=n0');
  await btn('A').click();
  await btn('被调者').click();
  await expect(btn('退出聚焦')).toBeVisible();
  await btn('放大').click();
  const area = page.locator('.react-flow__viewport');
  const snapshot = () => area.evaluate(el => [el.style.transform, el.closest('.canvas')!.className]);
  const before = await snapshot();
  const original = await area.elementHandle();
  await btn('邻接').click();
  await page.locator('aside section .row').first().click();
  await expect(page.locator('aside h2')).toContainText('trace');
  await btn('返回邻接').click();
  await btn('返回证据').click();
  const next = page.waitForRequest(r => r.url().includes('op=impact'));
  await btn('影响').click();
  const params = new URL((await next).url()).searchParams;
  expect(params.get('b')).toBe(a);
  expect(params.has('a')).toBe(false);
  await page.locator('aside [data-result=n1]').click();
  await expect(page.locator('aside h2')).toContainText('trace');
  await btn('返回影响').click();
  await btn('返回证据').click();
  expect(await snapshot()).toEqual(before);
  expect(await original!.evaluate(el => el.isConnected)).toBe(true);
});

test('directed paths and impact are single-version', async ({ page }) => {
  await mock(page);
  const { btn, search } = tools(page);
  await page.goto('/?atlas=1&a=' + a + '&b=' + b);
  await btn('搜索').click();
  await search('buildScene');
  await btn('查路径').click();
  const request = page.waitForRequest((r) => r.url().includes('op=paths'));
  await search('trace');
  expect(new URL((await request).url()).searchParams.has('a')).toBe(false);
  await expect(page.locator('.notice')).toContainText('buildScene → trace');
  await btn('上一级').click();
  await btn('影响').click();
  await expect(page.locator('.notice')).toContainText('测试覆盖未知');
});
test('private project handles missing head, refresh and later denial', async ({ page }) => {
  const flags = await mock(page);
  flags.missing = true;
  await page.route('**/project/map?*', async (route) => {
    const res = await page.request.get('/');
    return route.fulfill({
      contentType: 'text/html',
      body: (await res.text()).replace('id="root"', 'id="root" data-project-id="7" data-atlas-api="/api/atlas"'),
    });
  });
  const { btn, search } = tools(page);
  await page.goto('/project/map?mr=3&version=2&profile=CPU&focus=example&a=' + a + '&b=' + b);
  await btn('只看 A').click();
  await tools(page).btn('关系图').click();
  await expect(page.locator('.tile')).toHaveCount(6);
  expect(new URL(page.url()).search).toBe('?mr=3&version=2&b=' + a);
  flags.sameFile = true;
  await page.reload();
  await btn('搜索').click();
  await search('buildScene');
  await expect(page.locator('.source-peek pre')).toContainText('trace(');
  flags.deny = true;
  await page.locator('aside .row').filter({ hasText: '→ trace' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.locator('.tile,aside,.viewer')).toHaveCount(0);
});

test('a source graph link opens the requested layer and returns to the source root', async ({ page }) => {
  await mock(page);
  const { btn } = tools(page);
  await page.goto('/?atlas=1&b=' + b + '&layout=graph&view=source&focus=m0');
  await expect(page.locator('.canvas .tile')).toHaveCount(nodes.length);
  await expect(page.locator('.trail')).toHaveCount(0);
  await expect(btn('源码')).toHaveCount(0);
  await expect(btn('功能')).toHaveCount(0);
  await btn('上一级').click();
  await expect(page.locator('.canvas .tile')).toHaveCount(regions.length);
  await expect(btn('上一级')).toHaveCount(0);
  await btn('树状图').click();
  await expect(btn('源码')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.trail')).toHaveCount(1);
});

test('leaf link, zoom, pointer selection and profile recovery', async ({ page }) => {
  await mock(page);
  const { btn } = tools(page);
  await page.goto('/?atlas=1&b=' + b + '&focus=n0');
  await expect(btn('调用者')).toBeVisible();
  await btn('关闭侧栏').click();
  await btn('上一级').click();
  await tools(page).btn('关系图').click();
  await page.locator('.tile').first().click();
  await expect(btn('展开 · 5 个符号')).toBeVisible();
  await btn('关闭侧栏').click();
  await expect
    .poll(() => page.locator('.canvas').evaluate((el) => el.clientWidth))
    .toBe(page.viewportSize()!.width);
  // The midpoint of a curved path's bounding box can lie off its stroke.
  await btn('按需连线').click();
  const hit = await page
    .locator('.react-flow__edge-interaction')
    .first()
    .evaluate((el: SVGPathElement) => {
      const point = el.getPointAtLength(el.getTotalLength() / 2).matrixTransform(el.getScreenCTM()!);
      return { x: point.x, y: point.y };
    });
  await page.mouse.click(hit.x, hit.y);
  await expect(page.locator('aside')).toContainText('聚合关系');
  await btn('关闭侧栏').click();
  await btn('比较').click();
  await expect(btn('退出比较')).toBeVisible();
  await page.getByLabel('构建配置').selectOption('CPU');
  await expect(page.locator('.tile')).toHaveCount(6);
  await btn('交换版本').click();
  await expect.poll(() => new URL(page.url()).searchParams.get('b')).toBe(a);
  await btn('选择版本 B').click();
  await page.keyboard.press('Escape');
  await expect(btn('选择版本 B')).toBeFocused();
});

test('version menu uses a single title only for the exact MR head and keeps diagnostics separate', async ({ page }) => {
  await mock(page, true);
  const { btn } = tools(page);
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto('/?atlas=1&b=' + b);
  for (const sha of [b, a, b.slice(0, 8)]) {
    await page.locator('#root').evaluate((el, mrSha) => {
      el.dataset.mrSha = mrSha;
      el.dataset.mrTitle = '校验 <i>标题</i>';
    }, sha);
    await btn('选择版本 B').click();
    const row = page.locator('.version-option');
    await expect(row).toHaveText(sha === b ? '校验 <i>标题</i>' : '合成测试');
    await expect(row.locator('i, small')).toHaveCount(0);
    await btn('关闭').click();
  }
  await btn('覆盖提示').click();
  await expect(page.getByText('各配置收录情况')).toBeVisible();
});

test('map keyboard activation opens evidence and Escape restores the invoking control', async ({ page }) => {
  await mock(page);
  await page.goto('/?atlas=1&b=' + b);
  await tools(page).btn('关系图').click();
  await tools(page).btn('按需连线').click();
  for (const selector of ['.react-flow__node', '.react-flow__edge']) {
    const trigger = page.locator(selector).first();
    await trigger.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('complementary', { name: '证据' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    // Flow can replace the focused SVG again during viewport measurement.
    await page.evaluate(
      () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
    );
    await expect(trigger).toBeFocused();
  }
});

test('narrow profile matrix, single map from short chunks and ambiguous source records', async ({ page }) => {
  await mock(page, true);
  const { btn, shot, search } = tools(page);
  await page.setViewportSize({ width: 390, height: 600 });
  await page.goto('/?atlas=1&a=' + a + '&b=' + b);
  await tools(page).btn('关系图').click();
  await expect(page.getByLabel('构建配置').locator('option')).toHaveCount(41);
  await btn('列表').click();
  await btn('覆盖提示').press('Enter');
  const panel = page.locator('aside');
  await expect(panel).toContainText('收录范围改变');
  await expect(panel).toContainText('缺少该版本的测试覆盖报告');
  await expect(page.locator('.canvas')).not.toContainText('冲突');
  await expect(panel).toContainText('定义差异 · 2 个配置');
  const summary = panel.getByText('编译上下文差异 · 待核验 · 39 个配置');
  await summary.press('Space');
  await expect(panel.locator('details[open]')).toHaveCount(1);
  await summary.press('Space');
  await expect(panel.locator('details[open]')).toHaveCount(0);
  await summary.press('Enter');
  await panel.getByText(/^last-configuration/).scrollIntoViewIfNeeded();
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  expect(await panel.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await shot('warnings-390');
  await page.keyboard.press('Escape');
  await expect(btn('覆盖提示')).toBeFocused();
  await expect(btn('下一页')).toHaveCount(0);
  await expect(page.locator('.canvas .tile')).toHaveCount(regions.length);
  await expect(page.locator('.canvas .react-flow__edge')).toHaveCount(0);
  await btn('按需连线').click();
  await expect(page.locator('.canvas .react-flow__edge')).toHaveCount(edges.length);
  await btn('列表').click();
  await page.locator('aside .row').filter({ hasText: '输入解析' }).click();
  await expect(panel).toContainText('40 个构建配置');
  await btn('收起证据').click();
  await btn('搜索').click();
  await search('buildScene');
  await expect(panel.getByText(/查看来源/)).toContainText('80 条');
  await page.getByLabel('构建配置').selectOption('CPU-config-28');
  await expect(panel.getByText(/查看来源/)).toContainText('2 条');
  await expect(panel).toContainText('编译上下文差异 · 待核验');
  await expect(panel).not.toContainText('冲突');
  await panel.getByText(/查看来源/).click();
  await expect(panel.locator('.breakdown .row')).toHaveCount(2);
  await expect(panel).toContainText('2 个编译单元');
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await shot('definitions-390');
  await panel.getByText('12fee1').click();
  await expect(page.locator('.monaco-editor').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await panel.locator('.row').filter({ hasText: '→ trace' }).first().click();
  await expect(panel.getByText(/查看来源/)).toHaveCount(0);
});

test('chunks from a replaced index never mix on the map', async ({ page }) => {
  (await mock(page, true)).reindexed = true;
  await page.goto('/?atlas=1&b=' + b);
  await tools(page).btn('关系图').click();
  await expect(page.getByText('索引已更新，请重新打开此层')).toBeVisible();
  await expect(page.locator('.canvas .tile')).toHaveCount(0);
});

test('translation units distinguish otherwise identical functions without merging their IDs', async ({ page }) => {
  (await mock(page)).instances = true;
  const { btn, shot } = tools(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?atlas=1&b=' + b);
  await tools(page).btn('关系图').click();
  await page.locator('.tile').click();
  await expect(page.locator('aside')).toContainText('编译实例');
  await btn('展开 · 2 个符号').click();
  await expect(page.locator('.tile strong')).toHaveText(['cpu/run.cpp定义 L2', 'gpu/run.cpp定义 L2']);
  await shot('instance-map-390');
  await page.locator('.tile').filter({ hasText: 'cpu/run.cpp' }).click();
  await expect(page.locator('aside')).toContainText('lib/cpu/run.cpp');
  await expect(page.locator('aside h2')).toContainText('trace(double)');
  await btn('查路径').click();
  await page.getByRole('searchbox').fill('trace');
  await btn('查找').click();
  const target = page.locator('aside .row').filter({ hasText: 'gpu/run.cpp' });
  await target.waitFor();
  await shot('instance-search-390');
  const path = page.waitForRequest((r) => r.url().includes('op=paths'));
  await target.click();
  const params = new URL((await path).url()).searchParams;
  expect([params.get('focus'), params.get('target')]).toEqual(['n0', 'n1']);
  await expect(page.locator('.notice')).toContainText('cpu/run.cpp · 定义 L2 → trace · lib/gpu/run.cpp · 定义 L2');
});

test('definition differences exclude context variants and retain legacy evidence', async ({ page }) => {
  await mock(page, true);
  const { btn, search, shot } = tools(page);
  await page.setViewportSize({ width: 390, height: 720 });
  await page.goto('/?atlas=1&b=' + b);
  await btn('覆盖提示').click();
  await page.getByText('各配置收录情况').press('Space');
  const panel = page.locator('aside');
  await expect(panel).toContainText('CPU 8/8 就绪 · 编译上下文差异 2 项 · 定义差异 1 项');
  await expect(panel).toContainText('CPU-config-1 8/8 就绪 · 定义差异 1 项');
  await expect(panel).toContainText('CPU-config-2 8/8 就绪 · 编译上下文差异 2 项');
  await expect(panel).not.toContainText('定义差异 0 项');
  await shot('coverage-390');
  await btn('关闭侧栏').click();
  await page.getByLabel('构建配置').selectOption('CPU-config-1');
  await btn('搜索').click();
  await search('buildScene');
  await expect(panel).toContainText('定义差异');
  await expect(panel).not.toContainText('编译上下文差异');
  await panel.getByText(/查看来源/).press('Space');
  await expect(panel.locator('.breakdown .row')).toHaveCount(2);
});

test('same-file change evidence only appears in the corresponding leaf details', async ({ page }) => {
  const flags = await mock(page);
  const { btn, shot } = tools(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const url = '/?atlas=1&a=' + a + '&b=' + b + '&focus=n0';
  const hint = page.locator('aside small').filter({ hasText: '文件未改' });
  await page.goto(url);
  await expect(btn('源码 Diff')).toBeVisible();
  await expect(hint).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  flags.sameFile = true;
  await page.reload();
  await expect(hint).toHaveText('文件未改 · 编译指纹变化');
  await expect(btn('源码 Diff')).toBeVisible();
  await shot('compiled-390');
  await page.locator('aside .row').filter({ hasText: '→ trace' }).click();
  await expect(btn('源码 Diff')).toBeVisible();
  await expect(hint).toHaveCount(0);
  await page.locator('aside h2 button').last().click();
  await expect(hint).toHaveText('文件未改 · 关系变化');
  await btn('收起证据').click();
  await page.locator('.react-flow__node[data-id="n2"] .tile').click();
  await expect(hint).toHaveText('文件未改 · 编译指纹变化 · 关系变化');
  await shot('both-390');
});

test('drag blank tree space with the mouse without consuming an expand click', async ({ page }) => {
  await mock(page);
  await page.goto('/?atlas=1&b=' + b);
  const { btn } = tools(page);
  const map = page.locator('.tree-map');
  const root = page.locator('.tree-root');
  await expect(btn('展开 输入解析')).toBeVisible();
  const { x, y } = (await map.boundingBox())!;
  const start = (await root.boundingBox())!;
  await page.mouse.move(x + 150, y + 90);
  await page.mouse.down();
  await page.mouse.move(x + 220, y + 45, { steps: 5 });
  await page.mouse.up();
  const moved = (await root.boundingBox())!;
  expect(moved.x - start.x).toBeCloseTo(70, 0);
  expect(moved.y - start.y).toBeCloseTo(-45, 0);
  await btn('展开 输入解析').click();
  await expect(btn('查看证据 buildScene')).toBeVisible();
});

test('tree reads only expanded levels, preserves appended pages and restores leaf focus', async ({ page }) => {
  await mock(page, true);
  const { btn } = tools(page);
  const requests: URLSearchParams[] = [];
  page.on('response', (r) => {
    const params = new URL(r.url()).searchParams;
    if (params.get('op') === 'overview') requests.push(params);
  });
  await page.goto('/?atlas=1&a=' + a + '&b=' + b);
  const rows = page.locator('.tree-sheet > ul > li > .twig');
  await expect(rows).toHaveCount(2);
  expect(requests).toHaveLength(1);
  expect(requests[0].get('edges')).toBe('0');
  await btn('加载更多').click();
  await expect(rows).toHaveCount(3);
  expect(requests[1].get('offset')).toBe('2');
  await btn('展开 输入解析').press('Enter');
  const leaf = btn('查看证据 buildScene');
  await expect(leaf).toBeVisible();
  expect(requests[2].get('focus')).toBe('m0');
  await btn('折叠 输入解析').click();
  await btn('展开 输入解析').click();
  await expect(leaf).toBeVisible();
  expect(requests).toHaveLength(3);
  await leaf.press('Enter');
  await btn('邻接').click();
  await expect(page.locator('aside section .row').first()).toBeVisible();
  await expect(page.locator('.canvas')).toHaveCount(0);
  await btn('返回证据').click();
  await expect(leaf).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(leaf).toBeFocused();
  await btn('关系图').click();
  await expect(page.locator('.tile').first()).toBeVisible();
  expect(requests.at(-1)?.get('edges')).toBe('map');
  expect(requests.at(-1)?.get('view')).toBe('files');
  expect(requests.at(-1)?.has('focus')).toBe(false);
  await btn('树状图').click();
  await expect(leaf).toBeVisible();
  await expect(rows).toHaveCount(3);
  await btn('A').click();
  await expect(rows).toHaveCount(2);
  await btn('叠加').click();
  await expect(rows).toHaveCount(3);
});

test('a wider sibling leaves no break in the branch and method overloads keep their names', async ({ page }) => {
  await mock(page);
  await page.route('**/api/atlas?*', (route) => {
    const p = new URL(route.request().url()).searchParams;
    if (p.get('op') !== 'overview') return route.fallback();
    const rows = p.has('focus')
      ? ['void ()', 'void (int)'].map((signature, i) => ({
          ...nodes[i], name: 'Scene::run', kind: 'method', signature,
        }))
      : [
          { ...regions[0], name: 'Scene', kind: 'class' },
          { ...nodes[2], id: 'west', name: 'opposite', kind: 'file' },
          { ...nodes[2], name: 'wide_'.repeat(12), kind: 'file' },
        ];
    return route.fulfill({
      json: { project: '7', b, nodes: rows, more: false, total: rows.length, edges: [], warnings: [] },
    });
  });
  await page.goto('/?atlas=1&b=' + b);
  const { btn } = tools(page);
  await btn('展开 Scene').click();
  const branch = page.locator('li[data-branch=true]');
  await expect(branch.locator('ul .twig span')).toHaveText(['run()', 'run(int)']);
  await expect.poll(() => branch.evaluate((li) => {
    const path = li.closest('.tree-sheet')!.querySelector<SVGPathElement>('.spread-lines path')!;
    const inverse = path.getScreenCTM()!.inverse();
    const ink = (x: number, y: number) => path.isPointInStroke(new DOMPoint(x, y).matrixTransform(inverse));
    const parent = li.querySelector('.twig')!.getBoundingClientRect();
    const rows = Array.from(li.querySelectorAll(':scope > ul .twig'), (t) => t.getBoundingClientRect());
    const y = parent.top + parent.height / 2;
    const rail = rows[0].left - 16;
    return ink(parent.right + 1, y) && ink((parent.right + rail) / 2, y) && ink(rail, y + 4)
      && rows.every((row) => ink(row.left - 6, row.top + row.height / 2));
  })).toBe(true);
  await btn('查看证据 Scene::run(int)').click();
  await expect(page.locator('aside h2')).toHaveText('Scene::run(int)');
});

test('hollow rings retain status, line clearance and keyboard interaction at different scales', async ({ page }) => {
  await mock(page);
  const { btn } = tools(page);
  await page.goto('/?atlas=1&a=' + a + '&b=' + b);
  await btn('展开 输入解析').click();
  await expect(page.locator('.twig .orb').first()).toBeVisible();
  await btn('关系图').click();
  await expect(page.locator('.tile .orb')).toHaveCount(6);
  await expect(page.locator('.tile .orb path')).toHaveCount(4);
  await btn('按需连线').click();
  const target = page.locator('.tile.modified').first();
  for (const action of ['看全图', '切换主题', '缩小', '缩小', '缩小']) {
    await btn(action).click();
    await expect.poll(() => page.locator('.tile .orb').evaluateAll((rings) => {
      const boxes = rings.map((ring) => ring.getBoundingClientRect());
      const paths = document.querySelectorAll<SVGPathElement>('.react-flow__edge-path');
      return boxes.length === 6 && boxes.every((r) => r.width >= 12 && Math.abs(r.width - r.height) < 0.1) &&
        paths.length > 0 && [...paths].every((edge) => [0, edge.getTotalLength()].every((d) => {
          const pt = edge.getPointAtLength(d).matrixTransform(edge.getScreenCTM()!);
          return boxes.every((r) => Math.hypot(pt.x - r.x - r.width / 2, pt.y - r.y - r.height / 2) > r.width / 2);
        }));
    })).toBe(true);
  }
  await target.hover();
  const node = page.locator('.react-flow__node').filter({ has: page.locator('.modified') }).first();
  await node.press('Enter');
  await expect(node.locator('.tile.active .orb')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(node).toBeFocused();
  for (let i = 0; i < 9; i++) await btn('缩小').click();
  await expect(page.locator('.micro .orb circle')).toHaveCount(6);
  await expect(page.locator('.micro .orb path')).toHaveCount(4);
  await expect(page.locator('.micro .tile strong:visible')).toHaveCount(0);
  await target.hover();
  await expect(target.locator('strong')).toBeVisible();
});

test('operator captions read left to right and anonymous methods keep distinct anchors', async ({ page }) => {
  await mock(page);
  const parent = 'Engine::advance';
  const name = parent + '(Grid &, State &)::(anonymous class)::operator()';
  const leaves = [7, 14, 14].map((column, i) => ({
    ...nodes[i], name, kind: 'method', signature: 'void () const',
    after: { ...after, column }, profiles: i === 2 ? ['CPU', 'GPU'] : ['CPU'],
  }));
  await page.route('**/api/atlas?*', (route) => {
    const p = new URL(route.request().url()).searchParams;
    if (p.get('op') !== 'overview') return route.fallback();
    const rows = p.has('focus')
      ? [{ ...nodes[0], id: 'owner', name: parent, kind: 'method' }, ...leaves]
      : [{ ...regions[0], kind: 'method', name: parent },
        ...['RunCalculation', 'operator=', 'operator<<', 'operator>>', 'operator<=>'].map((name, i) =>
          ({ ...nodes[0], name, id: 'op' + i }))];
    return route.fulfill({
      json: { project: '7', b, nodes: rows, more: false, total: rows.length, edges: [], warnings: [] },
    });
  });
  await page.goto('/?atlas=1&b=' + b);
  const { btn } = tools(page);
  await btn('展开 ' + parent).click();
  const children = page.locator('li[data-branch=true] ul .twig span');
  await expect(children).toHaveText([
    parent, 'operator() · L2:7', 'operator() · L2:14 · 1 个配置', 'operator() · L2:14 · 2 个配置',
  ]);
  await children.last().click();
  await expect(page.locator('aside h2')).toHaveText(name + '() const');
  await expect(page.locator('.twig[aria-current=true]')).toHaveAttribute('data-place', leaves[2].id);
  await page.keyboard.press('Escape');
  await btn('关系图').click();
  await btn('缩小').click();
  await btn('缩小').click();
  const labels = page.locator('.tile:not(.region) strong');
  await expect(labels).toHaveCount(5);
  await expect.poll(() => labels.evaluateAll((items) =>
    items.every((item) => getComputedStyle(item).direction === 'ltr' && item.scrollWidth <= item.clientWidth),
  )).toBe(true);
});

test('same signature in different files is identifiable by source in tree and graph', async ({ page }) => {
  await mock(page);
  const name = '(anonymous namespace)::write';
  const rows = ['a.cpp', 'b.cpp', 'c.cpp'].map((file, i) => ({
    ...nodes[i], name, signature: i === 2 ? 'void (int)' : 'void ()',
    after: { ...after, path: 'src/' + file, line: 11 + i },
  }));
  await page.route('**/api/atlas?*', (route) => {
    if (new URL(route.request().url()).searchParams.get('op') !== 'overview') return route.fallback();
    return route.fulfill({ json: { project: '7', b, nodes: rows, more: false, total: 3, edges: [], warnings: [] } });
  });
  await page.goto('/?atlas=1&b=' + b);
  const { btn } = tools(page);
  await expect(page.locator('.twig span')).toHaveText([
    'write · L11 · a.cpp', 'write · L12 · b.cpp', name + '(int)',
  ]);
  await page.getByText('write · L12 · b.cpp', { exact: true }).click();
  await expect(page.locator('aside h2')).toHaveText(name + '()');
  await expect(page.locator('aside .source-peek').getByText('src/b.cpp:12:25', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await btn('关系图').click();
  await expect(page.locator('.tile strong')).toHaveText(['writeL11 · a.cpp', 'writeL12 · b.cpp', 'write(int)']);
  await page.locator('.tile').filter({ hasText: 'a.cpp' }).click();
  await expect(page.locator('aside')).toContainText('src/a.cpp:11:25');
});

test('tree zoom and branches survive change impact, navigation and panel resize', async ({ page }) => {
  await mock(page);
  const { btn } = tools(page);
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.goto('/?atlas=1&a=' + a + '&b=' + b);
  await btn('源码').click();
  await btn('展开 输入解析').click();
  const leaf = btn('查看证据 buildScene');
  const tree = await page.locator('.tree-map').elementHandle();
  const position = () => leaf.evaluate(el => {
    const r = el.getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2];
  });
  const [x, y] = await position();
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, -100);
  const percent = btn('恢复 100%');
  await expect(percent).toHaveText('125%');
  const point = await position();
  expect(Math.hypot(point[0] - x, point[1] - y)).toBeLessThan(5);
  await btn('变化影响').click();
  await expect(page.locator('.twig[data-place=n0]')).toHaveAttribute('data-impact', 'origin');
  await expect(page.locator('.twig[data-place=n1]')).toHaveAttribute('data-impact', 'hit');
  await expect(page.locator('.twig[data-place=n2]')).toHaveAttribute('data-impact', 'indirect');
  await page.locator('aside [data-result=n1]').click();
  await page.locator('.panel-grip').press('ArrowLeft');
  expect(await position()).toEqual(point);
  await btn('返回变化影响').click();
  await btn('关闭侧栏').click();
  await expect(btn('源码')).toHaveAttribute('aria-pressed', 'true');
  await expect(percent).toHaveText('125%');
  await expect(page.locator('.twig[data-impact]')).toHaveCount(0);
  expect(await tree!.evaluate(el => el.isConnected)).toBe(true);
  expect(await position()).toEqual(point);
  await percent.click();
  await expect(percent).toHaveText('100%');
  expect(await position()).toEqual([x, y]);
});

test('tree calls are explicit, directional, grouped and preserve evidence focus', async ({ page }) => {
  await mock(page);
  const { btn } = tools(page);
  const reads: URLSearchParams[] = [];
  const trail = [{ id: 'core', name: '核心' }];
  const focus = { ...nodes[0], trail };
  const incoming = { ...edge, source: 'n1', target: 'n0', kind: 'virtual', change: 'removed', before_count: 1, after_count: 0 };
  await page.route('**/api/atlas?*', (route) => {
    const p = new URL(route.request().url()).searchParams;
    const op = p.get('op');
    if (op === 'neighbors' || op === 'sites') reads.push(p);
    if (op !== 'neighbors') return route.fallback();
    const next = p.get('offset') === '3';
    return route.fulfill({ json: {
      project: '7', a, b, more: !next, total: 4, partial: true, warnings: [],
      nodes: next ? [focus, { ...nodes[2], id: 'later' }]
        : [focus, { ...nodes[1], trail }, { ...nodes[2], trail: [{ id: 'ui', name: '界面' }] }],
      edges: [
        { ...edge, target: 'n0' },
        ...(next ? [{ ...edge, target: 'later' }] : [
          incoming, { ...edge, target: 'n2', change: 'added', before_count: 0 },
          { ...edge, kind: 'member' }, { ...edge, source: 'n1', target: 'n2' },
        ]),
      ],
    } });
  });
  await page.goto('/?atlas=1&a=' + a + '&b=' + b);
  await btn('展开 输入解析').click();
  const trigger = btn('查看调用关系 buildScene');
  await expect(trigger).toBeAttached();
  expect(reads).toHaveLength(0);
  await trigger.press('Enter');
  const branch = page.locator('.call-branch');
  await expect(branch.locator('.call-row')).toHaveCount(3);
  expect(reads[0].get('view')).toBe('functional');
  expect(reads[0].get('focus')).toBe('n0');
  expect(reads[0].get('direction')).toBe('both');
  await expect(branch.locator('summary')).toHaveText(['核心 · 同组 2', '界面 1'], { useInnerText: true });
  await expect(branch).toContainText('部分收录');
  await expect(branch).toContainText('新增');
  const caller = branch.getByRole('button', { name: /^调用者 · trace/ });
  await expect(caller).toContainText('虚调用');
  await expect(caller).toContainText('移除调用 · 位置 1 → 0');
  await expect(caller).toContainText('看调用位置');
  await caller.press('Enter');
  await expect(page.locator('aside h2 button small')).toHaveText(['看定义', '看定义']);
  await expect(page.locator('aside')).toContainText('调用位置');
  const sites = reads.at(-1)!;
  expect([sites.get('op'), sites.get('focus'), sites.get('target'), sites.get('kind')])
    .toEqual(['sites', 'n1', 'n0', 'virtual']);
  await page.keyboard.press('Escape');
  await expect(caller).toBeFocused();
  await branch.locator('.more-branches').click();
  await expect(branch.locator('.call-row')).toHaveCount(4);
  await expect(branch).toContainText('未提供分组');
  expect(reads.at(-1)!.get('offset')).toBe('3');
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(btn('折叠 输入解析')).toBeVisible();
});

test('tree calls handle missing endpoints, changes of direction and collapsed owners on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mock(page);
  const { btn } = tools(page);
  await page.route('**/api/atlas?*', (route) => {
    const p = new URL(route.request().url()).searchParams;
    if (p.get('op') !== 'neighbors') return route.fallback();
    if (p.get('direction') === 'in') return route.fulfill({ status: 500, json: {} });
    return route.fulfill({ json: {
      project: '7', b, more: false, total: 1, partial: false, warnings: [],
      nodes: [nodes[0]], edges: p.get('direction') === 'out' ? [] : [edge],
    } });
  });
  await page.goto('/?atlas=1&b=' + b);
  await btn('源码').click();
  await btn('展开 输入解析').click();
  await btn('查看调用关系 buildScene').click();
  const branch = page.locator('.call-branch');
  await expect(branch).toContainText('缺少部分端点');
  await expect(branch.locator('.call-row')).toHaveCount(0);
  await btn('调用者').click();
  await expect(branch).toContainText('暂时无法读取索引');
  await btn('被调者').click();
  await expect(branch).toContainText('已读取的节点中没有符合条件的调用');
  await btn('折叠 输入解析').click();
  await btn('展开 输入解析').click();
  await expect(branch).toHaveCount(0);
});

test('tree skips neighbor pages with no calls before showing an empty result', async ({ page }) => {
  await mock(page);
  const { btn } = tools(page);
  const offsets: number[] = [];
  await page.route('**/api/atlas?*', route => {
    const p = new URL(route.request().url()).searchParams;
    if (p.get('op') !== 'neighbors') return route.fallback();
    const offset = Number(p.get('offset'));
    offsets.push(offset);
    return route.fulfill({ json: {
      project: '7', b, total: 3, more: !offset, partial: false, warnings: [],
      nodes: [nodes[0], offset ? nodes[1] : nodes[2]],
      edges: [offset ? edge : { ...edge, target: 'n2', kind: 'member' }],
    } });
  });
  await page.goto('/?atlas=1&b=' + b);
  await btn('展开 输入解析').click();
  await btn('查看调用关系 buildScene').click();
  await expect(page.locator('.call-branch .call-row')).toHaveCount(1);
  expect([...new Set(offsets)]).toEqual([0, 2]);
});

test('source directories append short pages, stop on failure and restore keyboard focus', async ({ page }) => {
  await mock(page);
  const { btn } = tools(page);
  const offsets: string[] = [];
  const folder = { ...regions[0], kind: 'directory', name: 'lib' };
  const files = Array.from({ length: 46 }, (_, i) => ({
    ...folder, kind: 'file', id: 'file' + i, name: 'lib/unit' + i + '.cpp',
  }));
  await page.route('**/api/atlas?*', (route) => {
    const p = new URL(route.request().url()).searchParams;
    if (p.get('op') !== 'overview') return route.fallback();
    const dir = p.get('focus') === folder.id;
    if (dir) {
      expect(p.get('limit')).toBe('150');
      if (p.get('offset') !== '0') offsets.push(p.get('offset')!);
      if (offsets.length === 1) return route.fulfill({ status: 503, json: {} });
    }
    const rows = !dir ? [folder] : p.get('offset') === '0' ? files.slice(0, 42)
      : offsets.length === 2 ? [] : files.slice(42);
    return route.fulfill({ json: {
      project: '7', b, nodes: rows, edges: [], total: dir ? files.length : 1,
      more: dir && offsets.length < 3, warnings: [],
    } });
  });
  await page.goto('/?atlas=1&b=' + b);
  await btn('源码').click();
  await expect(page.locator('.trail')).toContainText('本层 1 项 · 文件和目录');
  await btn('展开 lib').click();
  await expect(page.getByText('已读取 42 / 46 项')).toBeVisible();
  expect(offsets).toEqual([]);
  await page.locator('.tree-map').evaluate((el) => (el.scrollTop = el.scrollHeight));
  await expect(btn('重试')).toBeVisible();
  await btn('重试').press('Enter');
  await expect(page.getByText('未读到下一批条目')).toBeVisible();
  await expect(btn('重试')).toBeFocused();
  await btn('重试').press('Enter');
  await expect(btn('展开 lib/unit42.cpp')).toBeFocused();
  await expect(page.getByText('已读完 · 46 项').last()).toBeVisible();
  await btn('折叠 lib').click();
  await btn('展开 lib').click();
  await expect(btn('展开 lib/unit45.cpp')).toHaveText('unit45.cpp');
  expect(offsets).toEqual(['42', '42', '42']);
});

test('program entry requires a unique anchored function and keeps the search route', async ({ page }) => {
  await mock(page);
  const { btn } = tools(page);
  const main = { ...nodes[0], name: 'main', trail: [{ id: 'm0', name: '输入解析' }] };
  let hit = main;
  let exact = 2;
  await page.route('**/api/atlas?*', (route) => {
    const p = new URL(route.request().url()).searchParams;
    if (p.get('op') !== 'locate') return route.fallback();
    expect([p.get('q'), p.get('view')]).toEqual(['main', 'functional']);
    return route.fulfill({ json: {
      project: '7', b, nodes: [hit], exact_total: exact, total: 1, more: false,
    } });
  });
  const root = '/?atlas=1&b=' + b;
  await page.goto(root);
  await btn('程序入口 · main').click();
  await expect(page.locator('aside')).toContainText('多个同名');
  await expect(page.locator('.call-branch')).toHaveCount(0);
  await expect(btn('关系图 main')).toBeVisible();
  await page.locator('.search-hit .row').click();
  await expect(page.locator('.tree-root')).toContainText('输入解析');
  await expect(page.locator('.call-row')).toHaveCount(1);
  const top = await page.locator('.call-branch').evaluate((el) =>
    el.getBoundingClientRect().top - el.closest('.tree-map')!.getBoundingClientRect().top);
  expect(top).toBeLessThan(100);
  exact = 1;
  hit = { ...main, kind: 'method' };
  await page.goto(root);
  await btn('程序入口 · main').click();
  await expect(page.locator('aside')).toContainText('未找到可核实');
  hit = main;
  await page.goto(root);
  await btn('搜索').click();
  await page.getByRole('searchbox').fill('入口');
  await btn('查找').click();
  await expect(page.locator('.call-row')).toHaveCount(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.call-row').click();
  await btn('返回搜索').click();
  await expect(page.getByRole('searchbox')).toHaveValue('入口');
  await expect(page.locator('.search-hit .row')).toBeFocused();
  await page.goto(root + '&layout=graph');
  await btn('找程序入口').click();
  await expect(page.locator('[data-id="n0"] .tile.active')).toBeVisible();
  await expect(page.locator('.tree-map')).toHaveCount(0);
  await btn('上一级').click();
  await expect(btn('找程序入口')).toBeVisible();
  await expect(page.locator('aside')).toHaveCount(0);
});

test('ordinary branches append on scroll without losing earlier items', async ({ page }) => {
  await mock(page);
  const { btn } = tools(page);
  await page.route('**/api/atlas?*', (route) => {
    const p = new URL(route.request().url()).searchParams;
    if (p.get('op') !== 'overview' || p.get('focus') !== 'm0') return route.fallback();
    const next = p.get('offset') === '48';
    const rows = next ? [nodes[0]] : Array.from({ length: 48 }, (_, i) => ({
      ...nodes[1], id: 'f' + i, name: 'func' + i,
    }));
    return route.fulfill({ json: {
      project: '7', b, nodes: rows, edges: [], total: 49, more: !next, warnings: [],
    } });
  });
  await page.goto('/?atlas=1&b=' + b);
  await btn('展开 输入解析').click();
  await expect(btn('查看证据 func0')).toBeAttached();
  await page.locator('.tree-map').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await expect(btn('查看证据 buildScene')).toBeAttached();
  await expect(btn('查看证据 func0')).toBeAttached();
});

test('inline source checks B and removed A, keeps group and error actions usable', async ({ page }) => {
  const flags = await mock(page);
  const { btn } = tools(page);
  const reads: string[] = [];
  await page.route('**/api/atlas?*', (route) => {
    const p = new URL(route.request().url()).searchParams;
    if (p.get('op') === 'source') reads.push(p.get('b')!);
    if (p.get('op') !== 'overview' || p.get('focus')) return route.fallback();
    return route.fulfill({ json: {
      project: '7', a, b, warnings: [], total: 3, more: false, edges: [edges[0]],
      nodes: [regions[0], { ...regions[1], kind: 'file' }, { ...nodes[0], change: 'removed', after: null }],
    } });
  });
  await page.goto('/?atlas=1&a=' + a + '&b=' + b);
  await btn('查看证据 输入解析').click();
  await expect(btn('展开 · 5 个符号')).toBeVisible();
  expect(reads).toHaveLength(0);
  await btn('关闭侧栏').click();
  await btn('查看证据 几何建模').click();
  const code = page.locator('.source-peek .at-line');
  await expect(code).toContainText('trace(1)');
  expect(reads.at(-1)).toBe(b);
  await expect(btn('源码 Diff')).toBeVisible();
  await btn('关闭侧栏').click();
  await btn('查看证据 buildScene').click();
  await expect(code).toContainText('trace(0)');
  expect(reads.at(-1)).toBe(a);
  await expect(btn('源码 Diff')).toHaveCount(0);
  flags.mismatch = true;
  await btn('关闭侧栏').click();
  await btn('查看证据 buildScene').click();
  await expect(page.locator('.source-peek')).toContainText('源码与位置不匹配');
  await expect(code).toHaveCount(0);
  await expect(btn('调用者')).toBeEnabled();
});

test('inline source shows only real current-level call directions on groups', async ({ page }) => {
  await mock(page);
  const { btn } = tools(page);
  await page.goto('/?atlas=1&b=' + b);
  await btn('关系图').click();
  await btn('列表').click();
  await page.locator('aside .row').filter({ hasText: '输入解析' }).click();
  await expect(page.locator('aside')).toContainText('当前层');
  await expect(btn('被调者')).toHaveAttribute('aria-pressed', 'false');
  await expect(btn('调用者')).toHaveCount(0);
  await expect(page.locator('.source-peek')).toHaveCount(0);
  const url = page.url();
  await btn('被调者').click();
  await expect(btn('被调者')).toHaveAttribute('aria-pressed', 'true');
  await btn('退出聚焦').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await btn('被调者').click();
  await expect(btn('收起证据')).toBeVisible();
  await expect(btn('退出聚焦')).toBeInViewport();
  await btn('收起证据').click();
  await expect(page.locator('aside')).toHaveCount(0);
  await page.locator('.react-flow__pane').click({ position: { x: 8, y: 8 } });
  await expect(btn('退出聚焦')).toBeInViewport();
  await btn('退出聚焦').click();
  await expect(btn('被调者')).toHaveAttribute('aria-pressed', 'false');
  expect(page.url()).toBe(url);
});

test('deep source expansion reveals the new method column after it loads', async ({ page }) => {
  await mock(page);
  await page.setViewportSize({ width: 1100, height: 740 });
  const chain = ['src', 'Mesh', 'StructuredMesh', 'StructuredMesh.cpp'].map((name, i) => ({
    ...regions[i], name, kind: i === 3 ? 'file' : 'directory',
  }));
  const leaf = { ...nodes[0], name: 'StructuredMesh::calculateSurfaceIntersection', kind: 'method' };
  await page.route('**/api/atlas?*', (route) => {
    const p = new URL(route.request().url()).searchParams;
    if (p.get('op') !== 'overview') return route.fallback();
    const next = chain.findIndex((row) => row.id === p.get('focus')) + 1;
    return route.fulfill({ json: {
      project: '7', b, nodes: [chain[next] ?? leaf], edges: [], total: 1, more: false, warnings: [],
    } });
  });
  const { btn } = tools(page);
  await page.goto('/?atlas=1&b=' + b);
  await btn('源码').click();
  for (const item of chain) await btn('展开 ' + item.name).click();
  await expect(page.locator('.twig[data-place="n0"]')).toBeInViewport({ ratio: 0.99 });
  await expect(btn('折叠 StructuredMesh.cpp')).toBeInViewport();
});

test('dense graph keeps the line switch in the toolbar without a directory row', async ({ page }) => {
  await mock(page);
  const { btn } = tools(page);
  const files = regions.map((item) => ({ ...item, kind: 'file' }));
  const lines = files.flatMap(({ id: source }) =>
    files.filter((file) => file.id !== source).map(({ id: target }) => ({ ...edge, source, target })));
  await page.route('**/api/atlas?*', (route) => {
    const p = new URL(route.request().url()).searchParams;
    if (p.get('op') !== 'overview') return route.fallback();
    return route.fulfill({ json: {
      project: '7', b, nodes: files, edges: lines, total: files.length, more: false, warnings: [],
    } });
  });
  await page.goto('/?atlas=1&b=' + b + '&layout=graph');
  await expect(page.locator('.controls')).toContainText('按需连线');
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(page.locator('.trail')).toHaveCount(0);
    await expect(btn('列表')).toBeInViewport();
    await expect(btn('找程序入口')).toBeInViewport();
    await btn('按需连线').click();
    await expect(btn('全部连线')).toHaveAttribute('aria-pressed', 'true');
    await btn('全部连线').click();
    expect(await page.locator('.controls').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
});

test('file double-click survives the evidence panel covering or shifting the node', async ({ page }) => {
  await mock(page);
  const { btn } = tools(page);
  let expandable = true;
  await page.route('**/api/atlas?*', (route) => {
    const p = new URL(route.request().url()).searchParams;
    if (p.get('view') !== 'files' || p.get('op') !== 'overview') return route.fallback();
    const file = { ...regions[0], expandable, kind: 'file', name: 'src/scene.cpp' };
    return route.fulfill({ json: { project: '7', b, nodes: [file], edges: [], total: 1, more: false, warnings: [] } });
  });
  for (const width of [390, 1440, 320]) {
    expandable = width !== 320;
    const action = expandable ? '展开 · 5 个符号' : '邻接';
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/?atlas=1&b=' + b + '&layout=graph');
    const tile = page.locator('.tile').first();
    await tile.click();
    await expect(btn(action)).toBeVisible();
    await btn(width <= 850 ? '收起证据' : '关闭侧栏').click();
    const opened = page.waitForRequest((request) => {
      const q = new URL(request.url()).searchParams;
      return q.get('op') === (expandable ? 'overview' : 'neighbors') &&
        q.get('view') === 'source' && q.get('focus') === 'm0';
    });
    await tile.dblclick({ delay: 45 });
    await opened;
    await expect(btn('上一级')).toBeVisible();
    await expect(page.locator('.tile')).toHaveCount(nodes.length);
    await btn('上一级').click();
    await expect(btn(action)).toBeVisible();
    await btn(width <= 850 ? '收起证据' : '关闭侧栏').click();
    await expect(page.locator('.tile')).toHaveCount(1);
  }
});

test('colored impact traces appear on demand without replacing or moving the original canvas', async ({ page }) => {
  await mock(page);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { btn } = tools(page);
  await page.goto('/?atlas=1&layout=graph&view=functional&a=' + a + '&b=' + b);
  await expect(page.locator('.tile')).toHaveCount(regions.length);
  const canvas = page.locator('.react-flow__viewport');
  const position = () => canvas.evaluate(el => el.style.transform);
  const ready = await position();
  const strokes = page.locator('.impact-lines path');
  await expect(page.locator('.react-flow__edge-path,.react-flow__viewport-portal path')).toHaveCount(0);
  await btn('变化影响').click();
  await expect(strokes).toHaveCount(2);
  await expect(strokes.last()).toHaveAttribute('stroke', 'var(--gold)');
  await page.locator('aside [data-result=n1]').click();
  await expect(strokes).toHaveCount(1);
  expect(await position()).toEqual(ready);
  await btn('返回变化影响').click();
  await expect(strokes).toHaveCount(2);
  await btn('A').click();
  await expect(strokes).toHaveCount(0);
  await expect(page.locator('aside')).toHaveCount(0);
});

async function fileGraph(page: Page) {
  await mock(page);
  const files = Array.from({ length: 96 }, (_, i) =>
    ({ ...regions[0], id: 'file' + i, kind: 'file', name: 'src/file' + i + '.cpp' }));
  const links = files.flatMap(({ id: source }, i) => [1, 3, 7].map((gap) =>
    ({ ...edge, source, target: files[(i + gap) % files.length].id })));
  await page.route('**/api/atlas?*', (route) => {
    const p = new URL(route.request().url()).searchParams;
    if (p.get('view') !== 'files' || p.get('op') !== 'overview') return route.fallback();
    return route.fulfill({ json: {
      project: '7', b, nodes: files, edges: links, total: files.length, more: false, warnings: [],
    } });
  });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const url = '/?atlas=1&b=' + b + '&layout=graph';
  return { files, links, url };
}

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  const fixed = reducedMotion === 'reduce';
  test('dragging a ring ' + (fixed ? 'keeps nodes fixed with reduced motion' : 'moves every direct neighbor and preserves the drop'), async ({ page }) => {
    const { files, links, url } = await fileGraph(page);
    // Include reciprocal links, a self-reference and more than ten different neighbors.
    for (const peer of files.slice(1, 20)) links.push({ ...edge, source: peer.id, target: files[0].id });
    links.push({ ...edge, source: files[0].id, target: files[0].id });
    await page.emulateMedia({ reducedMotion });
    await page.goto(url);
    const rings = page.locator('.tile .orb'), viewport = page.locator('.react-flow__viewport');
    await expect(rings).toHaveCount(files.length);
    await expect(page.locator('.react-flow > canvas')).toHaveCount(0);
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
    const original = await viewport.getAttribute('style');
    const ring = page.locator('[data-id="file0"] .orb');
    const center = () => ring.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    const { x, y } = await center();
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 60, y + 12, { steps: 5 });
    const shifted = page.locator('.react-flow__node[style*="translate:"]');
    const responders = page.locator('.react-flow__node.responding');
    if (fixed) {
      await expect(page.getByText('节点固定', { exact: true })).toBeVisible();
      await expect(shifted).toHaveCount(0);
      await expect(responders).toHaveCount(0);
      await expect(page.locator('.pull-links path')).toHaveCount(0);
    } else {
      const expected = [...files.slice(1, 20), files[89], files[93], files[95]].map(p => p.id).sort();
      await expect.poll(() => responders.evaluateAll(rows => rows
        .filter(el => (el as HTMLElement).style.translate)
        .map(el => el.getAttribute('data-id')).sort())).toEqual(expected);
      await expect(page.locator('.pull-links path')).toHaveCount(2);
    }
    expect((await center()).x - x).toBeCloseTo(fixed ? 0 : 60, 1);
    await page.mouse.up();
    await expect(shifted).toHaveCount(0);
    await expect(page.locator('.tile.active, .ring-drag, .pull-links path, .responding')).toHaveCount(0);
    expect(await viewport.getAttribute('style')).toEqual(original);
    await expect.poll(async () => (await center()).x).toBeCloseTo(fixed ? x : x + 60, 1);
    expect((await center()).y).toBeCloseTo(fixed ? y : y + 12, 1);
    const { btn } = tools(page);
    await btn('布局').click();
    await btn('恢复默认').click();
    await expect.poll(async () => Math.abs((await center()).x - x)).toBeLessThan(15);
    await page.keyboard.press('Escape');
    await ring.click();
    await expect(page.locator('.tile.active')).toHaveCount(1);
  });
}

for (const withButton of [false, true] as const)
test('Ctrl drag locks neighbors on an occupied drop ' + (withButton ? 'with a left click' : 'without clicking'), async ({ page }) => {
  const { files, url } = await fileGraph(page);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(url);
  await expect(page.locator('.tile .orb')).toHaveCount(files.length);
  await expect(page.locator('.react-flow > canvas')).toHaveCount(0);
  const fixed = page.locator('.react-flow__viewport, .react-flow__node:not([data-id="file0"])');
  const positions = () => fixed.evaluateAll(rows => rows.map(el => {
    const { transform, translate } = (el as HTMLElement).style;
    return [transform, translate];
  }));
  const center = (id: string) => page.locator('[data-id="' + id + '"] .orb').evaluate(el => {
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, radius: r.width / 2 };
  });
  const before = await positions(), start = await center('file0'), occupied = await center('file1');
  await page.mouse.move(start.x, start.y);
  await page.keyboard.down('Control');
  if (withButton) {
    await page.mouse.down();
    await page.keyboard.up('Control');
  }
  await page.mouse.move(occupied.x, occupied.y, { steps: 5 });
  await expect(page.locator('.pull-links path')).toHaveCount(2);
  await expect(page.locator('.responding')).toHaveCount(0);
  expect(await positions()).toEqual(before);
  if (withButton) await page.mouse.up();
  else await page.keyboard.up('Control');
  await expect(page.locator('.ring-drag, .pull-links path, .dragging, .tile.active')).toHaveCount(0);
  const end = await center('file0');
  expect(Math.hypot(end.x - occupied.x, end.y - occupied.y)).toBeGreaterThanOrEqual(end.radius + occupied.radius);
  expect(end).not.toEqual(start);
  expect(await positions()).toEqual(before);
  await page.mouse.move(end.x, end.y);
  await page.mouse.down();
  await page.mouse.move(end.x + 35, end.y);
  await expect(page.locator('.responding')).toHaveCount(6);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(page.locator('.ring-drag, .pull-links path, .responding')).toHaveCount(0);
  const cancelled = await center('file0');
  expect(cancelled.x).toBeCloseTo(end.x, 2);
  expect(cancelled.y).toBeCloseTo(end.y, 2);
  expect(await positions()).toEqual(before);
});

test('motion can be disabled without moving the graph or changing spacing', async ({ page }) => {
  const { url, files } = await fileGraph(page);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const { btn } = tools(page);
  const toggle = page.getByRole('switch', { name: '动态效果' });
  const graph = page.locator('.react-flow__viewport, .react-flow__node');
  const positions = () => graph.evaluateAll(rows => rows.map(el => (el as HTMLElement).style.transform));
  await page.goto(url);
  await expect(graph).toHaveCount(files.length + 1);
  const before = await positions();
  await btn('布局').click();
  await expect(toggle).toBeChecked();
  await toggle.press('Space');
  await expect(toggle).not.toBeChecked();
  expect(await positions()).toEqual(before);
  await btn('恢复默认').click();
  await expect(toggle).not.toBeChecked();
  await page.reload();
  await expect(page.locator('.static-map .tile')).toHaveCount(files.length);
  await expect(page.locator('.react-flow > canvas')).toHaveCount(0);
  const saved = await positions();
  const box = (await page.locator('[data-id="file0"] .orb').boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  for (const [ctrl, left] of [[false, true], [true, false], [true, true]]) {
    await page.mouse.move(x, y);
    if (ctrl) await page.keyboard.down('Control');
    if (left) await page.mouse.down();
    await page.mouse.move(x + 60, y + 12, { steps: 4 });
    await expect(page.locator('.ring-drag, .pull-links path, .responding')).toHaveCount(0);
    if (left) await page.mouse.up();
    if (ctrl) await page.keyboard.up('Control');
    expect(await positions()).toEqual(saved);
  }
  await btn('功能').click();
  await btn('布局').click();
  await expect(toggle).not.toBeChecked();
  await expect(page.getByRole('slider', { name: '大小差异' })).toBeVisible();
  await expect(page.getByRole('slider', { name: '簇间距' })).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(page.locator('.static-map')).toHaveCount(0);
});

test('ring contrast changes sizes without moving nodes or dropping saved spacing', async ({ page }) => {
  const { files, links, url } = await fileGraph(page);
  for (const peer of files.slice(1, 20)) links.push({ ...edge, source: peer.id, target: files[0].id });
  await page.addInitScript(() => {
    const key = 'codeweave.atlas.layout.v1';
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ spacing: 60, cohesion: 40, separation: 35 }));
  });
  const { btn } = tools(page);
  const slider = page.getByRole('slider', { name: '大小差异' });
  const positions = () => page.locator('.react-flow__viewport, .react-flow__node')
    .evaluateAll(rows => rows.map(el => (el as HTMLElement).style.transform));
  const rings = page.locator('.tile .orb circle');
  const ratio = () => rings.evaluateAll(rows => {
    const sizes = rows.map(el => el.getBoundingClientRect().width);
    return Math.max(...sizes) / Math.min(...sizes);
  });
  await page.goto(url);
  await expect(rings).toHaveCount(files.length);
  const initial = await positions(), regular = await ratio();
  expect(regular).toBeGreaterThan(1.1);
  await btn('布局').click();
  await expect(slider).toHaveValue('50');
  await slider.press('Home');
  await expect.poll(ratio).toBeCloseTo(1, 2);
  expect(await positions()).toEqual(initial);
  await slider.press('End');
  await expect.poll(ratio).toBeGreaterThan(regular);
  expect(await positions()).toEqual(initial);
  await page.reload();
  await btn('布局').click();
  await expect(slider).toHaveValue('100');
  await expect(page.getByRole('slider', { name: '簇间距' })).toHaveValue('60');
  await btn('恢复默认').click();
  await expect(slider).toHaveValue('50');
});

test('file layout controls reflow in place and remember only the local preference', async ({ page }) => {
  const { files, url } = await fileGraph(page);
  const { btn } = tools(page);
  const slider = page.getByRole('slider', { name: '节点间距' });
  const rings = page.locator('.react-flow__node');
  const positions = () => rings.evaluateAll((rows) => rows.map((el) => (el as HTMLElement).style.transform));
  let requests = 0;
  page.on('request', (r) => { if (r.url().includes('/api/atlas')) requests++; });
  await page.goto(url);
  await expect(rings).toHaveCount(files.length);
  const initial = await positions(), before = requests;
  await btn('布局').click();
  await slider.press('End');
  await expect.poll(positions).not.toEqual(initial);
  await expect(rings).toHaveCount(files.length);
  expect(requests).toBe(before);
  await page.reload();
  await btn('布局').click();
  await expect(slider).toHaveValue('100');
  await btn('恢复默认').click();
  await expect(slider).toHaveValue('50');
  await slider.press('Escape');
  await expect(btn('布局')).toBeFocused();
});

test('file search locates duplicate names by path without replacing the graph', async ({ page }) => {
  const { files, url } = await fileGraph(page);
  files[7].name = 'lib/File23.cpp';
  const { btn } = tools(page);
  let reads = 0;
  page.on('request', (r) => { if (r.url().includes('op=locate')) reads++; });
  await page.goto(url);
  await expect(page.locator('.tile')).toHaveCount(files.length);
  const root = await page.locator('.react-flow__viewport').elementHandle();
  await btn('搜索').click();
  const query = page.getByLabel('符号或文件');
  await query.fill('FILE23.cpp');
  await expect(page.locator('.map-results .row')).toHaveCount(2);
  await query.fill('src/file23.cpp');
  await page.locator('.map-results .row').click();
  const hit = page.locator('.react-flow__node[data-id=file23] .tile.active .orb');
  await expect(hit).toBeVisible();
  expect(await root!.evaluate(el => el.isConnected)).toBe(true);
  expect(reads).toBe(0);
  const after = await root!.evaluate(el => el.style.transform);
  await btn('关闭侧栏').click();
  expect(await root!.evaluate(el => el.style.transform)).toEqual(after);
  await btn('看全图').click();
  await expect(page.locator('.tile')).toHaveCount(files.length);
});

test('graph switches between a full file map and functional groups without losing the view', async ({ page }) => {
  const { files, url } = await fileGraph(page);
  const { btn } = tools(page);
  await page.goto(url);
  const viewport = () => page.locator('.react-flow__viewport').evaluate((el) => el.style.transform);
  await expect(page.locator('.tile')).toHaveCount(files.length);
  await btn('放大').click();
  const before = await viewport();
  await btn('功能').click();
  await expect(btn('功能')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.tile')).toHaveCount(regions.length);
  await expect(page.locator('.tile').filter({ hasText: '输入解析' })).toBeAttached();
  await btn('文件').click();
  await expect.poll(viewport).toBe(before);
  await btn('看全图').click();
  await expect(page.locator('.tile')).toHaveCount(files.length);
  await page.goto(url + '&view=functional');
  await expect(btn('功能')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.tile')).toHaveCount(regions.length);
});

test('whole file graph keeps all links across zoom and works without a worker', async ({ page }) => {
  const { files, links, url } = await fileGraph(page);
  const { btn } = tools(page);
  const worker = page.waitForEvent('worker');
  await page.goto(url);
  await worker;
  const rings = page.locator('.tile .orb'), paths = page.locator('.react-flow__edge-path');
  const segments = page.locator('.react-flow__viewport-portal path');
  await expect(rings).toHaveCount(files.length);
  await expect(paths).toHaveCount(0);
  await expect(segments).toHaveCount(0);
  // Mounting a ring under a stationary pointer fires mouseover without mousemove.
  await rings.first().dispatchEvent('mouseover');
  await page.waitForTimeout(120); // Past the hover delay.
  await expect(paths).toHaveCount(0);
  await rings.first().hover();
  await expect(paths.first()).toBeVisible();
  await btn('按需连线').hover();
  await expect(paths).toHaveCount(0);
  await btn('按需连线').click();
  await expect(segments.first()).toBeAttached();
  const represented = async () => await paths.count() + await segments.evaluateAll((items) =>
    items.reduce((n, path) => n + path.getAttribute('d')!.split('M').length - 1, 0));
  await expect.poll(represented).toBe(links.length);
  await page.locator('.canvas').hover();
  await page.mouse.wheel(0, -500);
  await btn('看全图').click();
  await expect(rings).toHaveCount(files.length);
  await expect.poll(represented).toBe(links.length);
  await btn('全部连线').click();
  await expect(segments).toHaveCount(0);
  await page.addInitScript(() => Object.defineProperty(window, 'Worker', { value: undefined }));
  await page.reload();
  await expect(rings).toHaveCount(files.length);
  await expect(paths).toHaveCount(0);
  await rings.first().click();
  await expect(paths.first()).toBeVisible();
});

test.describe('touch graph', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test('the bottom sheet never pans or zooms the map, even over the selected ring', async ({ page }) => {
    const { files, url } = await fileGraph(page);
    await page.goto(url);
    const rings = page.locator('.tile .orb');
    await expect(rings).toHaveCount(files.length);
    const camera = () => page.locator('.react-flow__viewport').evaluate((el) => el.style.transform);
    const before = await camera();
    const bottom = await rings.evaluateAll((items) => items.map((item) => {
      const r = item.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, id: item.closest('[data-id]')!.getAttribute('data-id') };
    }).sort((a, b) => b.y - a.y)[0]);
    await page.touchscreen.tap(bottom.x, bottom.y);
    const close = tools(page).btn('收起证据');
    await expect(close).toBeVisible();
    await expect(page.locator(`[data-id="${bottom.id}"] .tile.active .orb`)).toBeAttached();
    expect(await camera()).toBe(before);
    await close.click();
    await expect.poll(camera).toBe(before);
  });
});

test('the inspector leaves a manually zoomed graph in place', async ({ page }) => {
  const { url } = await fileGraph(page);
  await page.goto(url);
  await expect(page.locator('.tile').first()).toBeVisible();
  const { btn } = tools(page);
  await btn('放大').click();
  const viewport = () => page.locator('.react-flow__viewport').evaluate((el) => el.style.transform);
  const before = await viewport();
  const box = await page.locator('.react-flow').boundingBox();
  await btn('列表').click();
  await expect(page.locator('aside .row').first()).toBeVisible();
  expect(await page.locator('.react-flow').boundingBox()).toEqual(box);
  await page.locator('aside .row').first().click();
  await expect(page.locator('aside[aria-label="证据"]')).toBeVisible();
  const grip = page.getByRole('separator', { name: '调整右侧栏宽度' });
  const { x, y } = (await grip.boundingBox())!;
  const width = () => page.locator('aside').evaluate((el) => el.offsetWidth);
  const initial = await width();
  await page.mouse.move(x + 4, y + 60);
  await page.mouse.down();
  await page.mouse.move(x - 86, y + 60, { steps: 6 });
  await page.mouse.up();
  expect(await width()).toBe(initial + 90);
  await grip.press('ArrowRight');
  expect(await width()).toBe(initial + 74);
  await grip.press('Enter');
  expect(await width()).toBe(initial);
  expect(await viewport()).toBe(before);
  await btn('关闭侧栏').click();
  expect(await viewport()).toBe(before);
});

test('tree arrows connect exact call IDs and distinguish a folded parent', async ({ page }) => {
  await mock(page);
  const { btn } = tools(page);
  const peer = { ...nodes[1], trail: [{ id: 'm1', name: regions[1].name }] };
  await page.route('**/api/atlas?*', route => {
    const p = new URL(route.request().url()).searchParams;
    const calls = p.get('op') === 'neighbors';
    if (!calls && p.get('op') !== 'overview') return route.fallback();
    const rows = calls ? [nodes[0], peer, nodes[2]] : !p.has('focus') ? regions :
      [p.get('focus') === 'm0' ? nodes[0] : p.get('focus') === 'm1' ? peer : nodes[2]];
    const links = [edge, { ...edge, target: 'n0' }, { ...edge, target: 'n2', kind: 'member' }];
    return route.fulfill({ json: { project: '7', a, b, nodes: rows, edges: calls ? links : [],
      more: false, total: rows.length, profiles: ['CPU'], warnings: [] } });
  });
  await page.goto('/?atlas=1&a=' + a + '&b=' + b);
  await btn('展开 输入解析').click();
  await btn('展开 粒子输运').click();
  await btn('查看调用关系 buildScene').click();
  const arrows = page.locator('.call-arrows > path[marker-end]');
  const guide = page.locator('.call-guide');
  await expect(arrows).toHaveCount(1); // self only, despite another trace
  await expect(guide).toHaveCount(1);
  await expect(page.getByText('仅定位上层').filter({ visible: true })).toHaveCount(1);
  await btn('展开 几何建模').click();
  await expect(arrows).toHaveCount(2);
  await expect(guide).toHaveCount(0);
  for (const action of ['放大', '放大', '恢复 100%', '缩小']) {
    await btn(action).click();
    await expect.poll(() => arrows.evaluateAll((paths) => {
      const ends = [...document.querySelectorAll('.tree-map .twig')].map(el => el.getBoundingClientRect());
      return paths.length === 2 && paths.every((line) => {
        const path = line as SVGPathElement;
        return [0, path.getTotalLength()].every(pos => {
          const tip = path.getPointAtLength(pos).matrixTransform(path.getScreenCTM()!);
          return ends.some(r => Math.abs(tip.x - r.left) < 5 && Math.abs(tip.y - (r.top + r.bottom) / 2) < 11);
        });
      });
    })).toBe(true);
  }
  await btn('折叠 几何建模').click();
  await expect(guide).toHaveCount(1);
  await page.locator('.call-branch summary').first().click();
  await expect(guide).toHaveCount(0);
  await btn('关闭调用关系').click();
  await expect(page.locator('.call-arrows')).toHaveCount(0);
});
