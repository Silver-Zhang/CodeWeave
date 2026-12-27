import { useId, useLayoutEffect, useRef, useState } from 'react';

type Route = { key: string; path: string; parent: boolean; selected: boolean };

// Run down the gutter of each branch. Cross columns in the gap between
// their sibling subtrees, rather than across a symbol's text.
function route(from: HTMLElement, to: HTMLElement, origin: { left: number; top: number; scale: number; narrow: boolean; labels: DOMRect[] }) {
  const { scale, narrow } = origin;
  const point = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    return { x: (r.left - origin.left) / scale - 2, y: (r.top - origin.top + r.height / 2) / scale };
  };
  const a = point(from), b = point(to);
  if (from === to) return `M${a.x} ${a.y-6}c-20 -10 -20 22 0 12`;
  const gap = a.y < b.y ? 10 : 16;
  // The narrow tree is stacked, with one shared gutter beyond the labels.
  const start = narrow ? gap : a.x - gap, end = narrow ? gap : b.x - gap;
  let cross = (a.y + b.y) / 2;
  if (start !== end) {
    const below = a.y > b.y ? from : to;
    const above = below === from ? to : from;
    let branch = below.closest('li');
    while (branch && !branch.parentElement!.contains(above)) branch = branch.parentElement!.closest('li');
    // In the two-sided tree a list item has display:contents and no box of its own.
    if (branch) {
      const boundary = branch.getClientRects().length ? branch : below.closest('details') ?? below;
      cross = (boundary.getBoundingClientRect().top - origin.top) / scale - 1;
    }
    // Walk up to the first clear gap across the columns this segment traverses.
    const left = origin.left + Math.min(start, end) * scale;
    const right = origin.left + Math.max(start, end) * scale;
    for (const rect of origin.labels) {
      if (rect.right <= left || rect.left >= right) continue;
      const y = origin.top + cross * scale;
      if (y > rect.top - 2 * scale && y < rect.bottom + 2 * scale)
        cross = (rect.top - origin.top) / scale - 2;
    }
  }
  return `M${a.x} ${a.y}H${start}V${cross}H${end}V${b.y}H${b.x}`;
}

function showHint(element: HTMLElement, visible: boolean) {
  const hint = element.querySelector<HTMLElement>('.call-parent')!;
  if (hint.hidden !== !visible) hint.hidden = !visible;
}

export default function CallArrows({ focus }: { focus: string }) {
  const layer = useRef<SVGSVGElement>(null);
  const marker = useId();
  const [routes, setRoutes] = useState<Route[]>([]);
  useLayoutEffect(() => {
    const svg = layer.current!;
    const sheet = svg.parentElement!;
    function draw() {
      const twigs = new Map(Array.from(sheet.querySelectorAll<HTMLElement>('.twig[data-place]'),
        (el) => [el.dataset.place, el]));
      const owner = twigs.get(focus);
      const { left, top } = svg.getBoundingClientRect();
      const labels = sheet.classList.contains('spread')
        ? Array.from(sheet.querySelectorAll('.twig button:first-child > span'), el => el.getBoundingClientRect())
          .sort((a, b) => b.top - a.top)
        : [];
      const origin = { left, top, labels, scale: svg.getScreenCTM()!.a, narrow: sheet.closest('.stage')!.clientWidth <= 760 };
      const next: Route[] = [];
      const groups = sheet.querySelectorAll<HTMLElement>('.call-branch details[open]');
      for (const group of groups) {
        const summary = group.querySelector('summary')!;
        const rows = Array.from(group.querySelectorAll<HTMLButtonElement>('.call-row'), row => {
          const peer = twigs.get(row.dataset.peer);
          const trail: string[] = JSON.parse(row.dataset.ancestors!);
          const parent = peer ? undefined : trail.map(id => twigs.get(id)).find(t => t?.querySelector('button[aria-expanded]'));
          return { row, peer, parent };
        });
        // Only all-guide groups can share a label. Keep each distinct ancestor.
        const shared = rows.length > 1 && rows.every(r => r.parent);
        showHint(summary, shared);
        const guides = new Map<HTMLElement, typeof rows[number]>();
        for (const item of rows) {
          const { row, parent } = item;
          showHint(row, !shared && !!parent);
          if (shared && parent && (!guides.has(parent) || row.matches('[aria-current=true]'))) {
            guides.set(parent, item);
          }
        }
        for (const { row, peer, parent } of shared ? guides.values() : rows) {
          const selected = row.matches('[aria-current=true]');
          if (!owner || (!peer && !parent)) continue;
          const incoming = row.dataset.from !== focus;
          const path = peer ? route(incoming ? peer : owner, incoming ? owner : peer, origin)
            : route(shared && !selected ? summary : row, parent!, origin);
          next.push({ key: row.dataset.edge!, path, parent: !peer, selected });
        }
      }
      setRoutes(next);
    }
    let frame = 0;
    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(draw);
    }
    const changes = new MutationObserver(records => {
      if (records.some(r => !svg.contains(r.target))) schedule();
    });
    changes.observe(sheet, { childList: true, subtree: true, attributeFilter: ['open', 'hidden', 'aria-current'] });
    const resize = new ResizeObserver(schedule);
    resize.observe(sheet);
    resize.observe(sheet.parentElement!);
    resize.observe(sheet.closest('.stage')!);
    sheet.addEventListener('animationend', schedule);
    draw();
    return () => {
      changes.disconnect();
      resize.disconnect();
      sheet.removeEventListener('animationend', schedule);
      cancelAnimationFrame(frame);
    };
  }, [focus]);
  return (
    <svg className="call-arrows" ref={layer} aria-hidden="true">
      <defs>
        <marker id={marker} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
          <path d="M0 0 6 3 0 6Z" fill="currentColor" />
        </marker>
      </defs>
      {routes.map(({ key, path, parent, selected }) => (
        <path key={key} d={path} className={parent ? 'call-guide' : undefined}
          aria-current={selected || undefined}
          markerEnd={parent ? undefined : `url(#${marker})`} />
      ))}
    </svg>
  );
}
