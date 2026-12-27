import CallArrows from './CallArrows';
import NodeMark from './NodeMark';
import Calls, { type CallScope } from './Calls';
import useContinuation from './useContinuation';
import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import Icon from './Icon';
import ZoomBar from './ZoomBar';
import { symbolLocation, changes, kinds, placeName, useQuery, impactText, type Impact, type MapData, type Place } from './query';
import './tree.css';
import './spread.css';
import { useSpread } from './spread';

// Scoped to one history frame, never shared between comparisons or profiles.
export class TreeState {
  open = new Set<string>();
  pages = new Map<string, MapData[]>();
  top = 0;
  left = 0;
  gutter = 0;
  zoom = 1;
  current?: string;
}

// Add scroll room only when a user moves the tree. Short branches then pan
// just like a large tree, without adding a scrollbar to the initial view.
function allowPan(box: HTMLElement, state: TreeState) {
  if (state.gutter) return;
  state.gutter = Math.ceil(Math.max(box.clientWidth, box.clientHeight) / 2);
  box.style.setProperty('--gutter', state.gutter + 'px');
}

function TreeZoom({ holder, state }: { holder: React.RefObject<HTMLDivElement | null>; state: TreeState }) {
  const [level, display] = useState(state.zoom);
  function scale(factor: number, at?: WheelEvent) {
    const box = holder.current!;
    const next = Math.min(2.5, Math.max(0.25, state.zoom * factor));
    if (next === state.zoom) return;
    const bounds = box.getBoundingClientRect();
    const x = at ? at.clientX - bounds.left : box.clientWidth / 2;
    const y = at ? at.clientY - bounds.top : box.clientHeight / 2;
    const left = (box.scrollLeft - state.gutter + x) * next / state.zoom;
    const top = (box.scrollTop - state.gutter + y) * next / state.zoom;
    allowPan(box, state);
    state.zoom = next;
    box.style.setProperty('--tree-zoom', String(next));
    box.scrollTo(left + state.gutter - x, top + state.gutter - y);
    display(next);
  }
  useLayoutEffect(() => {
    const box = holder.current!;
    function wheel(e: WheelEvent) {
      if (!e.deltaY || e.shiftKey || (e.deltaX && !e.ctrlKey)) return;
      e.preventDefault();
      const delta = e.deltaMode ? 16 * e.deltaY : e.deltaY;
      scale(1.25 ** (-Math.sign(delta) * Math.min(1, Math.abs(delta) / 100)), e);
    }
    box.addEventListener('wheel', wheel, { passive: false });
    return () => box.removeEventListener('wheel', wheel);
  }, [state, holder]);
  function reset() {
    const box = holder.current!;
    state.zoom = 1;
    state.gutter = 0;
    box.style.setProperty('--tree-zoom', '1');
    box.style.setProperty('--gutter', '0px');
    const root = box.querySelector<HTMLElement>('.spread .tree-root');
    if (root) {
      const stage = box.closest('.stage')!;
      box.scrollTo(root.offsetLeft + root.offsetWidth / 2 - stage.clientWidth / 2,
        root.offsetTop + root.offsetHeight / 2 - stage.clientHeight / 2);
    } else box.scrollTo(0, 0);
    display(1);
  }
  return <ZoomBar level={level} change={scale} reset={reset} label="恢复 100%" />;
}

interface Scope extends CallScope {
  impact?: Map<string, Impact>;
  state: TreeState;
  calls?: string;
  focus?: string;
  selected?: string;
  inspect: (p: Place) => void;
}

function Branch({ scope, parent, first, reveal }: {
  scope: Scope; parent?: Place; first?: MapData; reveal?: { current: boolean };
}) {
  const { pair, view, project, changed, state, visible } = scope;
  const id = parent?.id ?? '';
  const directory = view === 'source' && parent?.kind === 'directory';
  const prefix = parent && ['class', 'struct'].includes(parent.kind) ? parent.name + '::' : '';
  const [pages, save] = useState(() => state.pages.get(id) ?? []);
  const [loading, load] = useState(!first && !pages.length);
  const [retry, setRetry] = useState(false);
  useLayoutEffect(() => {
    if (retry) {
      setRetry(false);
      load(true);
    }
  }, [retry]);
  const all = first ? [first, ...pages] : pages;
  const items = all.flatMap((page) => page.nodes);
  const last = all.at(-1);
  const list = useRef<HTMLUListElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const restore = useRef(false);
  const callPosition = useRef<{ card: Element; x: number } | null>(null);
  const { data, error: failure } = useQuery<MapData>(
    loading
      ? {
          ...pair,
          op: 'overview',
          view,
          focus: parent?.id ?? scope.focus,
          changes: changed ? '1' : undefined,
          edges: '0',
          offset: items.length,
          limit: directory ? 150 : 48,
        }
      : null,
    project,
  );
  // A short page is valid. A page that cannot advance must wait for a retry.
  const error = failure || (data?.more && !data.nodes.length ? '未读到下一批条目' : undefined);
  useContinuation(more, !!last?.more && !loading && !error, load, directory);
  useLayoutEffect(() => {
    if (error) {
      if (restore.current && document.activeElement === document.body) more.current?.focus();
      restore.current = false;
      return;
    }
    if (!data) return;
    // Appending a wider sibling can shift an already visible call card.
    const card = scope.calls && list.current?.querySelector('.call-branch');
    if (card && !card.closest('.spread')) callPosition.current = { card, x: card.getBoundingClientRect().left };
    const next = [...pages, data];
    state.pages.set(id, next);
    save(next);
    load(false);
    if (document.activeElement === more.current || (restore.current && document.activeElement === document.body)) {
      const start = items.filter(visible).length;
      requestAnimationFrame(() => {
        if (document.activeElement !== document.body && document.activeElement !== more.current) return;
        const buttons = list.current?.querySelectorAll<HTMLButtonElement>(':scope > li > .twig > button:first-child');
        (buttons?.[start] ?? more.current ?? buttons?.[start - 1])?.focus();
      });
    }
    restore.current = false;
  }, [data, error]);
  useLayoutEffect(() => {
    if (!callPosition.current) return;
    const { card, x } = callPosition.current;
    callPosition.current = null;
    card.closest('.tree-map')?.scrollBy(card.getBoundingClientRect().left - x, 0);
  }, [pages]);
  // Measure the loaded column once per explicit expansion, never on paging or history restore.
  useLayoutEffect(() => {
    if (!reveal?.current || (loading && !error) || !list.current) return;
    reveal.current = false;
    const box = list.current.closest('.tree-map');
    const owner = list.current.parentElement?.querySelector(':scope > .twig');
    if (!box || !owner || owner.closest('.spread')) return;
    const bounds = box.getBoundingClientRect();
    const row = owner.getBoundingClientRect();
    if (row.bottom < bounds.top || row.top > bounds.bottom) return;
    const column = list.current.getBoundingClientRect();
    const bottom = Math.min(column.bottom, column.top + Math.min(210, box.clientHeight / 2));
    const top = Math.max(0, Math.min(bottom - bounds.bottom + 16, row.top - bounds.top - 16));
    const left = box.clientWidth > 760 ? Math.max(0, column.right - bounds.right + 16) : 0;
    if (left || top) box.scrollBy({ left, top, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  }, [loading, error, reveal]);
  const shown = items.filter(visible);
  const progress = last && (directory || last.more || all.length > 1)
    ? (last.more ? '已读取 ' + items.length + ' / ' : '已读完 · ') + last.total + ' 项' +
      (directory ? ' · 文件和目录' : '') +
      (shown.length === items.length ? '' : ' · 当前显示 ' + shown.length + ' 项')
    : '';
  const names = new Set<string>(),
    duplicates = new Set<string>();
  for (const p of shown) {
    if (names.has(p.name)) duplicates.add(p.name);
    names.add(p.name);
  }
  return (
    <ul ref={list} data-total={directory && (last?.more || all.length > 1) ? last?.total : undefined}>
      {progress && <li className="directory-count"><small role="status">{progress}</small></li>}
      {shown.map((p) => (
        <Entry
          key={p.id}
          place={p}
          scope={scope}
          prefix={prefix}
          overloaded={duplicates.has(p.name)}
          location={symbolLocation(p, shown)}
        />
      ))}
      {error ? (
        <li>
          <span role="status">{error}</span>
          <button
            ref={more}
            onClick={() => {
              restore.current = true;
              load(false);
              setRetry(true);
            }}
          >
            重试
          </button>
        </li>
      ) : loading && !items.length ? (
        <li>
          <small role="status">正在读取…</small>
        </li>
      ) : (
        !shown.length && !(directory && last?.more) && (
          <li>
            <small>当前范围暂无条目</small>
          </li>
        )
      )}
      {last && !last.more && all.length > 1 && (
        <li className="directory-count"><small>{progress}</small></li>
      )}
      {(last?.more || (!last && !loading)) && !error && (
        <li>
          <button
            className="more-branches"
            aria-label={directory ? '继续读取目录' : '加载更多'}
            ref={more}
            aria-disabled={loading}
            onClick={() => { restore.current = true; load(true); }}
          >
            {loading ? '正在读取…' : directory ? '继续读取' : '加载更多'}　{items.length} / {last?.total}
          </button>
        </li>
      )}
    </ul>
  );
}

function Entry({
  place: p,
  scope,
  overloaded,
  location,
  prefix,
}: {
  place: Place;
  scope: Scope;
  overloaded: boolean;
  location?: string;
  prefix: string;
}) {
  const { state, inspect, selected } = scope;
  const [open, setOpen] = useState(() => state.open.has(p.id));
  const reveal = useRef(false);
  const row = useRef<HTMLDivElement>(null);
  const name = location
    ? p.name.split('::').at(-1) + ' · ' + location
    : p.unit || overloaded ? placeName(p)! : p.name;
  const mark = changes[p.change];
  const impact = scope.impact?.get(p.id);
  const description = [kinds[p.kind] ?? p.kind, p.expandable && p.count + ' 个符号', mark, impact && impactText[impact]]
    .filter(Boolean)
    .join(' · ');
  function toggle() {
    if (open && row.current?.parentElement?.querySelector('.call-branch')) scope.toggleCalls();
    if (open) state.open.delete(p.id);
    else state.open.add(p.id);
    reveal.current = !open;
    setOpen(!open);
  }
  const callable = !p.expandable && ['function', 'method'].includes(p.kind);
  const calling = callable && scope.calls === p.id;
  const details = '查看证据 ' + name;
  return (
    <li data-branch={open || calling}>
      <div
        className="twig"
        ref={row}
        data-place={p.id}
        data-impact={impact}
        data-open={open || calling}
        aria-current={selected === p.id ? 'true' : undefined}
      >
        <button
          aria-expanded={p.expandable ? open : undefined}
          aria-label={p.expandable ? (open ? '折叠 ' : '展开 ') + name : details}
          aria-description={description}
          title={placeName(p) + ' · ' + description}
          onClick={p.expandable ? toggle : () => inspect(p)}
        >
          {p.expandable ? <Icon name="下拉" /> : <NodeMark change={p.change} />}
          <span dir="auto">
            {scope.view === 'source' && p.kind === 'file'
              ? name.split('/').at(-1)
              : p.kind === 'method' && name.startsWith(prefix) ? name.slice(prefix.length) : name}
          </span>
          {p.expandable && mark && <NodeMark change={p.change} />}
        </button>
        {callable && (
          <button
            className="call-trigger"
            aria-label={(calling ? '收起调用关系 ' : '查看调用关系 ') + name}
            aria-expanded={calling}
            title="查看一层静态调用"
            onClick={() => scope.toggleCalls(calling ? undefined : p.id)}
          >
            <Icon name="影响" />调用
          </button>
        )}
        {p.expandable && (
          <button title={details} aria-label={details} onClick={() => inspect(p)}>
            <Icon name="详情" />
          </button>
        )}
      </div>
      {calling && (
        <>
          <span className="twig-line" aria-hidden="true" />
          <Calls place={p} scope={scope} />
        </>
      )}
      {open && (
        <>
          <span className="twig-line" aria-hidden="true" />
          <Branch scope={scope} parent={p} reveal={reveal} />
        </>
      )}
    </li>
  );
}

export default function Tree({ root, data, located, guide, ...scope }: Scope & {
  root: string; data?: MapData; located?: Place; guide?: () => void;
}) {
  const holder = useRef<HTMLDivElement>(null);
  const drag = useRef({ x: 0, y: 0 });
  const { state } = scope;
  useLayoutEffect(() => {
    const el = holder.current!;
    el.scrollTop = state.top;
    el.scrollLeft = state.left;
  }, [state]);
  useSpread(holder, !!located);
  const origin = useRef<{ top: number; left: number; trigger: HTMLElement } | null>(null);
  useLayoutEffect(() => {
    const box = holder.current!;
    const active = box.querySelector<HTMLElement>('.call-trigger[aria-expanded=true]');
    if (active) {
      origin.current = {
        top: (box.scrollTop - state.gutter) / state.zoom,
        left: (box.scrollLeft - state.gutter) / state.zoom, trigger: active,
      };
      if (active.closest('.spread')) return;
      const rect = active.closest('li')!.querySelector('.call-branch')!.getBoundingClientRect();
      const bounds = box.getBoundingClientRect();
      box.scrollLeft += Math.max(0, rect.right - bounds.right + 20);
      box.scrollTop += Math.max(0, rect.top - bounds.top - Math.max(50, box.clientHeight * .18));
    } else if (origin.current) {
      const { top, left, trigger } = origin.current;
      if (trigger.isConnected) trigger.focus({ preventScroll: true });
      box.scrollTo(left * state.zoom + state.gutter, top * state.zoom + state.gutter);
      origin.current = null;
    }
  }, [scope.calls]);
  const path = (located?.trail ?? data?.trail)?.map((item) => item.name).join(' / ');
  return (
    <>
      <div
        className="tree-map"
        ref={holder}
        style={{ '--gutter': state.gutter + 'px', '--tree-zoom': state.zoom } as CSSProperties}
        onPointerDown={(e) => {
          if (e.pointerType !== 'mouse' || e.button !== 0 ||
              (e.target as Element).closest('button,a,input,select,summary,.tree-root,.call-branch,.directory-count')) return;
          const box = e.currentTarget;
          e.preventDefault();
          box.setPointerCapture(e.pointerId);
          drag.current = { x: box.scrollLeft - state.gutter + e.clientX, y: box.scrollTop - state.gutter + e.clientY };
        }}
        onPointerMove={(e) => {
          const box = e.currentTarget;
          if (!box.hasPointerCapture(e.pointerId) || e.pointerType !== 'mouse') return;
          allowPan(box, state);
          box.scrollTo(drag.current.x + state.gutter - e.clientX, drag.current.y + state.gutter - e.clientY);
        }}
        onScroll={(e) => {
          state.top = e.currentTarget.scrollTop;
          state.left = e.currentTarget.scrollLeft;
        }}
      >
        <div className="tree-paper">
          <div
            className={located ? 'tree-sheet located' : 'tree-sheet'}
            style={{ '--rows': data?.nodes.filter(scope.visible).length ?? 1 } as CSSProperties}
          >
            <svg className="spread-lines" aria-hidden="true"><path /></svg>
            {scope.calls && <CallArrows focus={scope.calls} />}
            <strong className="tree-root" title={path || root}>
              <Icon name="树状图" />
              {located ? path || '未提供分组' : data?.trail?.at(-1)?.name || root}
              {guide && <button className="entry-guide" onClick={guide}>程序入口 · main</button>}
            </strong>
            {located ? (
              <ul><Entry place={located} scope={scope} overloaded={false} prefix="" /></ul>
            ) : <Branch scope={scope} first={data} />}
          </div>
        </div>
      </div>
      <TreeZoom holder={holder} state={state} />
    </>
  );
}
