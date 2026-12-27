import { test, expect } from 'vitest';
import { projectImpact } from './impact';
import { arcBend, captions, directionalNode, overviewLinks, placeNodes, placeOutsideNeighbors, referenceCounts } from './layout';
import { placeName, mainLinks, type Link, type Place } from './query';

const link = (source: string, target: string, count: number) =>
  ({ source, target, kind: 'direct', after_count: count, before_count: 0 }) as Link;
const links = [link('a', 'b', 9), link('a', 'c', 1), link('b', 'a', 4), link('a', 'd', 2), link('c', 'b', 1)];
const places = ['a', 'b', 'c', 'd', 'isolated'].map((id) => ({ id }) as Place);

test('impact arrows follow one version and build profile to a visible origin', () => {
  const step = (id: string, distance: number, toward?: string, side = 'b', profile = 'one') =>
    ({ id, impact_paths: [{ side, profile, distance, toward, trail: ['root', id + '.cc'] }] }) as Place;
  const nodes = [step('a', 0), step('b', 1, 'a'), step('c', 2, 'b'),
    step('d', 1, 'a', 'a'), step('e', 2, 'b', 'b', 'other')];
  const files = new Map(nodes.map((p) => [p.id + '.cc', p]));
  const arrows = [
    { from: 'a.cc', to: 'b.cc', direct: true },
    { from: 'b.cc', to: 'c.cc', direct: false },
  ];
  expect(projectImpact(nodes, '叠加', files, 'c').traces).toEqual(arrows);
  expect(projectImpact(nodes, '叠加', files, 'a').traces).toEqual(arrows);
  expect(projectImpact(nodes, 'A', files).related.map((p) => p.id)).toEqual(['d']);
  expect(projectImpact(nodes, 'B', files, 'e').traces).toEqual([]);
  expect(projectImpact(nodes, 'B', undefined).marks.get('root')).toBe('origin');
});

test('the compact layer preserves incoming-only vertices and reverse directions', () => {
  const shown = mainLinks(links);
  expect(shown).toContain(links[0]);
  expect(shown).toContain(links[2]);
  expect(shown).toContain(links[3]);
  expect(shown).not.toContain(links[1]);
  expect(mainLinks(links, 'a')).toContain(links[1]);
  expect(shown.every((l) => links.includes(l))).toBe(true);
});

test.each([true, false])('stable positions survive changing layers, portrait=%s', (portrait) => {
  const layout = placeNodes(new Map(), places, links, portrait);
  expect(placeNodes(new Map(), [...places].reverse(), links, portrait)).toEqual(layout);
  const next = placeNodes(layout, places.slice(2), links.slice(2), portrait);
  expect(next).toEqual(layout);
  expect(next.size).toBe(places.length);
  for (const [id, p] of next)
    for (const [key, q] of next) {
      if (id !== key) expect(Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y))).toBeGreaterThan(79);
    }
});

test('labels disambiguate shared namespaces without changing names', () => {
  const names = ['input::parse01', 'input::parse08', 'input::grid::run', 'output::grid::run'];
  expect(captions(names.map((name) => ({ name }) as Place))).toEqual([
    'parse01',
    'parse08',
    'input::grid::run',
    'output::grid::run',
  ]);
});

test('instance captions keep only the distinguishing translation unit suffix', () => {
  const units = ['lib/cpu/run.cpp', 'lib/gpu/run.cpp', 'lib/core/load.cpp'];
  expect(captions(units.map((unit) => ({ name: 'math::step', unit }) as Place))).toEqual([
    'cpu/run.cpp',
    'gpu/run.cpp',
    'load.cpp',
  ]);
});

test('overloads in a single translation unit use the actual definition lines', () => {
  const overloads = [11, 28].map((line) => ({ name: 'trim', unit: 'lib/input.cpp', after: { line } }) as Place);
  expect(overloads.map(placeName)).toEqual(['trim · lib/input.cpp · 定义 L11', 'trim · lib/input.cpp · 定义 L28']);
});

test('rare changed links between already covered endpoints stay visible', () => {
  const changed = [
    { ...link('a', 'c', 1), change: 'removed' },
    { ...link('a', 'd', 1), change: 'modified' },
  ] as Link[];
  const shown = mainLinks([link('a', 'b', 80), link('c', 'b', 60), link('d', 'c', 90), ...changed]);
  for (const item of changed) expect(shown).toContain(item);
});

test('dense changed links keep endpoint representatives and all selected neighbors', () => {
  const all = places.flatMap((p) =>
    places.filter((q) => q !== p).map((q) => ({ ...link(p.id, q.id, 1), change: 'added' as const })),
  );
  const visible = mainLinks(all);
  expect(visible.length).toBeLessThan(all.length);
  for (const p of places) expect(visible.some((l) => l.source === p.id || l.target === p.id)).toBe(true);
  expect(mainLinks(all, 'a').filter((l) => l.source === 'a' || l.target === 'a')).toHaveLength(8);
});

test('function captions keep names when the index supplies only a type', () => {
  const functions = ['run', 'step', 'step'].map((name, i) => ({
    name: 'Scene::' + name,
    kind: 'method',
    signature: i === 2 ? 'void (int)' : 'void ()',
  }) as Place);
  expect(captions(functions)).toEqual(['run', 'step()', 'step(int)']);
  expect(placeName(functions[0])).toBe('Scene::run()');
});

test('arcs prefer the clear side of intervening nodes and self links stay finite', () => {
  const a = { x: 0, y: 0 }, b = { x: 400, y: 0 };
  expect(arcBend(a, b, [a, b])).toBeGreaterThan(0);
  expect(arcBend(a, b, [a, b, { x: 200, y: 17 }])).toBeLessThan(0);
  expect(arcBend(b, a, [a, b, { x: 200, y: 17 }])).toBeGreaterThan(0);
  expect(arcBend(a, a, [a])).toBe(0);
  const diagonal = { x: 300, y: 300 };
  expect(arcBend(a, diagonal, [a, diagonal, { x: 138, y: 162 }])).toBeLessThan(0);
});

test('the force layout keeps all 772 positions, is deterministic, and pins existing slots', () => {
  const files = Array.from({ length: 772 }, (_, i) => ({ id: 'file-' + i }) as Place);
  const references = files.flatMap(({ id }, i) => Array.from({ length: 7 }, (_, j) =>
    link(id, files[(i * 9 + j * 101 + 17) % files.length].id, j + 1)));
  const origin = new Map<string, { x: number; y: number }>();
  const frames: Float32Array[] = [];
  const large = placeNodes(new Map(), files, references, false, true, origin, undefined, frames);
  expect(frames).toHaveLength(8);
  expect(frames[0]).not.toEqual(frames.at(-1));
  expect(frames.at(-1)).toEqual(new Float32Array([...large.values()].flatMap(({ x, y }) => [x, y])));
  const reordered = placeNodes(new Map(), [...files].reverse(), [...references].reverse(), false);
  expect(large).toEqual(reordered);
  expect(origin.size).toBe(files.length);
  expect(origin).not.toEqual(large);
  expect(large.size).toBe(files.length);
  expect(new Set([...large.values()].map((p) => p.x + ':' + p.y)).size).toBe(files.length);
  expect([...large.values()].every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
  expect(placeNodes(large, files.slice(201, 218), [], false)).toEqual(large);
  const extended = placeNodes(large, [...files, { id: 'extra' } as Place], references, false);
  expect(extended.size).toBe(773);
  for (const [id, point] of large) expect(extended.get(id)).toEqual(point);
});

test('ring sizes count distinct known sources and the overview shows a bounded subset', () => {
  const calls = [
    link('a', 'b', 70),
    { ...link('a', 'b', 55), kind: 'virtual' },
    link('c', 'b', 2),
    link('b', 'b', 80),
    link('unknown', 'b', 15),
    { ...link('d', 'b', 10), kind: 'member' },
  ] as Link[];
  expect(referenceCounts(places, calls).get('b')).toBe(2);
  const defaultLines = overviewLinks(calls.slice(0, 4), 2);
  expect(defaultLines).toEqual([calls[0], calls[2]]);
});

test('spotlight can add a neighbor without moving the graph, and arrows choose a spatial neighbor', () => {
  const points = new Map([['a', { x: 0, y: 0 }], ['b', { x: 200, y: 0 }], ['c', { x: 0, y: 110 }]]);
  const nearby = placeOutsideNeighbors(points, [{ id: 'a' }, { id: 'external' }] as Place[], points.get('a')!);
  expect([...nearby].slice(0, 3)).toEqual([...points]);
  expect(Math.hypot(nearby.get('external')!.x, nearby.get('external')!.y)).toBeLessThan(150);
  expect(directionalNode('a', points, { x: 1, y: 0 })).toBe('b');
  expect(directionalNode('a', points, { x: 0, y: 1 })).toBe('c');
  expect(directionalNode('a', points, { x: -1, y: 0 })).toBeUndefined();
});
