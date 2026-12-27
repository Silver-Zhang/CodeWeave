import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import Canvas, { type Camera } from './Canvas';
import { DEFAULT_LAYOUT } from './islands';
import { LARGE_MAP_SIZE, type Point, type placeNodes } from './layout';
import type { Link, Place } from './query';

type DisplayedNode = { id: string; position: Point; data: { active: boolean } };

vi.mock('@xyflow/react', async (importOriginal) => ({
  ...await importOriginal<typeof import('@xyflow/react')>(),
  getViewportForBounds: () => ({ x: 23, y: 41, zoom: .4 }),
  ReactFlow: ({ children, nodes, viewport }: {
    children: ReactNode;
    nodes: DisplayedNode[];
    viewport: Camera['view'];
  }) => (
    <div data-testid="flow" data-viewport={JSON.stringify(viewport)}>
      {nodes.map(({ id, position, data }) => (
        <span key={id} data-testid={id} data-position={JSON.stringify(position)} data-active={data.active} />
      ))}
      {children}
    </div>
  ),
  Background: () => null,
  ViewportPortal: ({ children }: { children: ReactNode }) => children,
}));

const workers: LayoutWorker[] = [];

class LayoutWorker {
  onmessage?: (event: MessageEvent<{ slots: Camera['positions'] }>) => void;
  onerror?: (event: ErrorEvent) => void;
  terminate = vi.fn();
  postMessage = vi.fn<(request: Parameters<typeof placeNodes>) => void>();

  constructor() {
    workers.push(this);
  }

  reply(slots: Camera['positions']) {
    this.onmessage?.(new MessageEvent('message', { data: { slots } }));
  }
}

const places: Place[] = Array.from({ length: LARGE_MAP_SIZE }, (_, i) => ({
  id: 'file-' + i,
  name: 'File ' + i,
  kind: 'file',
  change: 'unchanged',
  count: 0,
  expandable: false,
  profiles: [],
  before: null,
  after: null,
}));
const links: Link[] = [{
  source: places[0].id,
  target: places[1].id,
  kind: 'include',
  change: 'unchanged',
  before_count: 1,
  after_count: 1,
  added_profiles: [],
  removed_profiles: [],
  profiles: [],
  before: null,
  after: null,
}];

const positions = (gap: number, shift = 0) => new Map(places.map(({ id }, i) =>
  [id, { x: i * gap + shift, y: 0 }]));
const spacing = (value: number) => ({ ...DEFAULT_LAYOUT, spacing: value });
const layoutInput = <input type="range" aria-label="簇间距" />;
const props = {
  places,
  links,
  motionEnabled: false,
  layoutControl: layoutInput,
  select: vi.fn(),
  expand: vi.fn(),
  dark: false,
};

beforeEach(() => {
  workers.length = 0;
  vi.stubGlobal('Worker', LayoutWorker);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('applying settings leaves the graph, zoom control, and selection in place until the new layout arrives', () => {
  const camera: Camera = { positions: new Map() };
  const selection = places[1].id;
  const first = positions(100);
  const { rerender } = render(<Canvas {...props} camera={camera} settings={DEFAULT_LAYOUT} selection={selection} />);
  act(() => workers[0].reply(first));

  const control = screen.getByRole('slider', { name: '簇间距' });
  const scene = screen.getByTestId('flow');
  const viewport = scene.dataset.viewport;
  control.focus();

  rerender(<Canvas {...props} camera={camera} settings={spacing(70)} selection={selection} />);
  expect(workers[1].postMessage).toHaveBeenCalledTimes(1);
  expect(workers[1].postMessage.mock.calls[0][0][6]).toEqual(spacing(70));
  expect(screen.getByTestId('flow')).toBe(scene);
  expect(document.activeElement).toBe(control);
  expect(camera.positions).toBe(first);
  expect(screen.getByTestId(selection).dataset.active).toBe('true');

  act(() => workers[1].reply(positions(60, 1000)));
  expect(camera.positions.get(selection)).toEqual(first.get(selection));
  expect(camera.positions.get(places[2].id)).toEqual({ x: 160, y: 0 });
  expect(screen.getByTestId('flow').dataset.viewport).toBe(viewport);
  expect(document.activeElement).toBe(control);
  expect(screen.getByTestId(selection).dataset.active).toBe('true');
});

test('only the latest settings can apply, including a reset to defaults', () => {
  const camera: Camera = { positions: new Map() };
  const first = positions(100);
  const { rerender } = render(<Canvas {...props} camera={camera} settings={DEFAULT_LAYOUT} />);
  act(() => workers[0].reply(first));
  rerender(<Canvas {...props} camera={camera} settings={spacing(15)} />);
  rerender(<Canvas {...props} camera={camera} settings={spacing(80)} />);
  expect(workers[1].terminate).toHaveBeenCalled();
  act(() => workers[1].reply(positions(150)));
  expect(camera.positions).toBe(first);

  rerender(<Canvas {...props} camera={camera} settings={spacing(80)} />);
  expect(workers).toHaveLength(3);
  act(() => workers[2].reply(positions(85)));
  const accepted = camera.positions;
  expect(accepted.get(places[2].id)!.x - accepted.get(places[1].id)!.x).toBe(85);
  act(() => workers[1].reply(positions(155)));
  expect(camera.positions).toBe(accepted);

  rerender(<Canvas {...props} camera={camera} settings={spacing(60)} />);
  rerender(<Canvas {...props} camera={camera} settings={spacing(80)} />);
  act(() => workers[3].reply(positions(60)));
  expect(camera.positions).toEqual(accepted);
  expect(workers).toHaveLength(4);

  rerender(<Canvas {...props} camera={camera} settings={DEFAULT_LAYOUT} />);
  expect(workers[4].postMessage.mock.calls[0][0][6]).toEqual(DEFAULT_LAYOUT);
  act(() => workers[4].reply(first));
  expect(camera.positions).toEqual(first);
});
