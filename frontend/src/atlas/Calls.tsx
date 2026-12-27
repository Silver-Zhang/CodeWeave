import { useLayoutEffect, useRef, useState } from 'react';
import useContinuation from './useContinuation';
import Icon from './Icon';
import {
  callChange, linkId, placeName, relations, symbolLabel, symbolLocation, useQuery,
  type Link, type MapData, type Pair, type Place,
} from './query';

export interface CallScope {
  pair: Pair;
  project: string;
  view: string;
  changed?: boolean;
  visible: (node: Place) => boolean;
  selectedCall?: Link;
  toggleCalls: (id?: string) => void;
  visibleLink: (edge: Link) => boolean;
  inspectCall: (link: Link, places: Place[], origin: HTMLButtonElement) => void;
}

const directions = { both: '全部', in: '调用者', out: '被调者' } as const;

// These are references to indexed symbols. Never expand another ownership
// branch, infer a call from membership, or join endpoints by their label.
function groupCalls(data: MapData, focus: string, scope: CallScope) {
  const nodes = new Map(data.nodes.map((p) => [p.id, p]));
  const home = nodes.get(focus)?.trail?.[0]?.id;
  type Row = { link: Link; peer: Place; label: string; direction: string; arrow: string };
  const groups = new Map<string | undefined, { title: string; rows: Row[] }>();
  let missing = !nodes.has(focus);
  let count = 0;
  for (const link of data.edges) {
    if (!['direct', 'virtual'].includes(link.kind) || !scope.visibleLink(link)) continue;
    const incoming = link.target === focus;
    const self = incoming && link.source === focus;
    if (!incoming && link.source !== focus) continue;
    const p = nodes.get(incoming ? link.source : link.target);
    if (!p || !nodes.has(focus)) {
      missing = true;
      continue;
    }
    if (!scope.visible(p) || (scope.changed && link.change === 'unchanged')) continue;
    const branch = p.trail?.[0];
    const key = branch?.id;
    const title = branch ? branch.name + (key === home ? ' · 同组' : '') : '未提供分组';
    if (!groups.has(key)) groups.set(key, { title, rows: [] });
    const location = symbolLocation(p, data.nodes);
    count++;
    groups.get(key)!.rows.push({
      link, peer: p,
      label: location ? p.name + ' · ' + location : symbolLabel(p),
      direction: self ? '自调用' : incoming ? '调用者' : '被调者',
      arrow: self ? '↻' : incoming ? '←' : '→',
    });
  }
  return { groups, missing, count };
}

export default function Calls({ place, scope }: { place: Place; scope: CallScope }) {
  const [direction, choose] = useState<keyof typeof directions>('both');
  const [pages, save] = useState<MapData[]>([]);
  const [loading, load] = useState(true);
  const [retry, setRetry] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const controls = useRef<HTMLDivElement>(null);
  // The focus node is repeated after page one and is not part of the cursor.
  const offset = pages.reduce((n, page, i) => n + page.nodes.length -
    Number(i > 0 && page.nodes.some((p) => p.id === place.id)), 0);
  const last = pages.at(-1);
  const { data, error: failure } = useQuery<MapData>(loading ? {
    ...scope.pair, op: 'neighbors', view: scope.view, focus: place.id, direction, offset, limit: 150,
  } : null, scope.project);
  const error = failure || (data?.more && !data.nodes.some((p) => !offset || p.id !== place.id)
    ? '未读到下一批关系' : undefined);
  useContinuation(more, !!last?.more && !loading && !error, load);
  useLayoutEffect(() => {
    if (retry) { setRetry(false); load(true); }
    if (!data || error) return;
    if (document.activeElement === more.current && !data.more)
      controls.current?.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus({ preventScroll: true });
    save([...pages, data]);
    load(false);
  }, [data, error, retry]);
  function resetEvidence() {
    if (scope.selectedCall) scope.toggleCalls(place.id);
  }
  const calls = last && groupCalls({
    ...last,
    nodes: [...new Map(pages.flatMap((page) => page.nodes.map((p) => [p.id, p] as const))).values()],
    edges: [...new Map(pages.flatMap((page) => page.edges.map((l) => [linkId(l), l] as const))).values()],
  }, place.id, scope);
  // A page of neighbors can contain only non-call or filtered edges.
  const searching = last?.more && !calls?.count;
  useLayoutEffect(() => {
    if (searching && !loading && !error) load(true);
  }, [searching, loading, error]);
  return (
    <section className="call-branch" aria-label={'静态调用 ' + place.name}>
      <div className="bar" ref={controls}>
        <strong title={placeName(place)}>{place.name}</strong>
        <div className="strip">
          {(Object.keys(directions) as (keyof typeof directions)[]).map((key) => (
            <button
              key={key}
              aria-label={directions[key]}
              aria-pressed={direction === key}
              onClick={() => {
                if (direction === key) return;
                resetEvidence();
                choose(key);
                save([]);
                load(true);
              }}
            >
              {key === 'in' && '← '}{directions[key]}{key === 'out' && ' →'}
            </button>
          ))}
        </div>
        <button aria-label="关闭调用关系" onClick={() => scope.toggleCalls()}><Icon name="关闭" /></button>
      </div>
      {calls && (
        <>
          <small role="status">
            {searching ? '已读部分暂无匹配调用' : '静态调用 · 已显示 ' + calls.count + ' 条'}
            {pages.some((page) => page.partial) && ' · 部分收录'}
            {calls.missing && ' · 缺少部分端点'}
          </small>
          {!calls.groups.size && !last?.more && <small role="status">已读取的节点中没有符合条件的调用</small>}
          {[...calls.groups].map(([id, group]) => (
            <details
              key={JSON.stringify([direction, id])}
              open
              onToggle={(e) => {
                if (!e.currentTarget.open && e.currentTarget.querySelector('[aria-current=true]')) resetEvidence();
              }}
            >
              <summary>
                {group.title} <small>{group.rows.length}</small>
                <small hidden className="call-parent">仅定位上层</small>
              </summary>
              {group.rows.map(({ link, peer, label, direction, arrow }) => {
                const delta = scope.pair.a && link.change !== 'unchanged'
                  ? `${callChange(link)} · 位置 ${link.before_count} → ${link.after_count}` : '';
                const description = [direction, placeName(peer), label, relations[link.kind], delta, '看调用位置']
                  .filter(Boolean).join(' · ');
                return (
                  <button
                    key={linkId(link)}
                    className="call-row"
                    data-edge={linkId(link)}
                    data-peer={peer.id}
                    data-from={link.source}
                    data-ancestors={JSON.stringify((peer.trail ?? []).map(p => p.id).reverse())}
                    title={description}
                    aria-current={scope.selectedCall && linkId(scope.selectedCall) === linkId(link) ? 'true' : undefined}
                    aria-label={description}
                    onClick={(e) => scope.inspectCall(link, [place, peer], e.currentTarget)}
                  >
                    <span aria-hidden="true">{arrow}</span>
                    <span>{label}
                      <small hidden className="call-parent">仅定位上层</small>
                      {delta && <small className={link.change}>{delta}</small>}
                    </span>
                    {link.kind === 'virtual' && <small>虚调用</small>}
                    <small className="site-action">看调用位置</small>
                  </button>
                );
              })}
            </details>
          ))}
        </>
      )}
      {error ? (
        <div role="status">
          <small>{error}</small>
          <button onClick={() => { load(false); setRetry(true); }}>重试</button>
        </div>
      ) : last?.more ? (
        <button className="more-branches" ref={more} aria-disabled={loading} onClick={() => load(true)}>
          {loading ? '正在读取…' : '继续读取调用'} · 节点 {offset} / {last.total}
        </button>
      ) : !last && <small role="status">正在读取调用关系…</small>}
    </section>
  );
}
