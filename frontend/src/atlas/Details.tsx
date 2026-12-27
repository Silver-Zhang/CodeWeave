import Icon from './Icon';
import { captions } from './layout';
import { useEffect, useRef, useState } from 'react';
import {
  useQuery,
  placeName,
  symbolLabel,
  kinds,
  changes,
  callChange,
  relations,
  locationText,
  linkId,
  type Pair,
  type Place,
  type Link,
  type MapData,
} from './query';
import { SourcePreview, Sites, Pages, type Evidence } from './Evidence';

function PlaceRow({ p, unit, select, locate }: { p: Place; unit?: string; select: () => void; locate?: () => void }) {
  const anchor = p.after || p.before;
  return (
    <button className="row" data-result={p.id} onClick={locate ?? select}>
      <strong>{symbolLabel(p)}</strong> <b className={p.change}>{changes[p.change]}</b>
      {locate && <small className="result-path">{p.trail?.map((t) => t.name).join(' › ') || '归属未提供'} · 树中查看调用</small>}
      {unit && <small title={p.unit}>编译单元 · {unit}</small>}
      <small>
        {p.distance != null && (p.distance ? p.distance + ' 跳 · ' : '起点 · ')}
        {kinds[p.kind] ?? p.kind} · {anchor ? locationText(anchor) : p.profiles.join(' / ')}
      </small>
    </button>
  );
}
interface Scope {
  pair: Pair;
  project: string;
}
export interface SearchState { q: string; offset: number; id?: string; guide?: boolean }
function onMap(nodes: Place[], text: string) {
  const q = text.trim().toLowerCase();
  if (!q) return [];
  const hits: Place[][] = [[], [], [], []];
  for (const p of nodes) {
    const path = p.name.toLowerCase();
    if (!path.includes(q)) continue;
    const name = path.slice(path.lastIndexOf('/') + 1);
    hits[path === q || name === q ? 0 : name.startsWith(q) ? 1 : name.includes(q) ? 2 : 3].push(p);
  }
  return hits.flat();
}
export function Search({
  pair,
  project,
  view,
  choose,
  target, saved, locate, remember, canvas,
}: {
  view: string; choose: (p: Place) => void; target?: string;
  saved?: SearchState; locate?: (p: Place) => void; remember?: (s: SearchState) => void;
  canvas?: Place[];
} & Scope) {
  const [value, set] = useState(saved?.q ?? '');
  const [q, query] = useState(saved?.q ?? '');
  const [offset, go] = useState(saved?.offset ?? 0);
  const auto = useRef(saved?.guide);
  const restore = useRef(saved?.id);
  const entry = !!locate && q === '入口';
  const local = canvas && !entry ? onMap(canvas, value) : [];
  const { data, error } = useQuery<MapData>(q ? {
    ...pair, op: 'locate', view: locate ? 'functional' : view,
    q: entry ? 'main' : q, limit: entry ? 8 : undefined, offset,
  } : null, project);
  const found = new Set(local.map((p) => p.id));
  const rows = data?.nodes.filter((p) => {
    if (found.has(p.id)) return false;
    if (!entry) return true;
    const anchor = p.after ?? (pair.a ? p.before : null);
    return p.name === 'main' && p.kind === 'function' && !p.expandable &&
      anchor?.path && anchor.sha256 && Number.isInteger(anchor.line) && anchor.line > 0;
  }) ?? [];
  useEffect(() => {
    if (!data) return;
    if (entry && auto.current && data.exact_total === 1 && rows.length === 1) {
      auto.current = false;
      locate?.(rows[0]);
    } else if (restore.current) {
      document.querySelector<HTMLElement>(`.atlas aside [data-result="${CSS.escape(restore.current)}"]`)?.focus();
      restore.current = undefined;
    }
  }, [data]);
  return (
    <>
      {target && <p>路径起点 · {target}</p>}
      <form
        className="bar"
        onSubmit={(e) => {
          e.preventDefault();
          go(0);
          auto.current = true;
          query(value.trim());
          remember?.({ q: value.trim(), offset: 0 });
        }}
      >
        <input
          autoFocus
          type="search"
          aria-label="符号或文件"
          placeholder={canvas ? '在图中定位，或查找符号' : '符号或文件'}
          title="查找编译实例时，可在符号名后加空格和单元路径"
          value={value}
          onChange={(e) => {
            auto.current = false;
            set(e.target.value);
            query('');
          }}
        />
        <button disabled={!value.trim()}>查找</button>
      </form>
      {!!local.length && (
        <>
          <h3>在图中定位 · {local.length}</h3>
          <div className="map-results">
            {local.map((p) => (
              <button className="row" key={p.id} data-result={p.id} onClick={() => choose(p)}>
                <strong>{p.name.split('/').at(-1)}</strong>
                {p.name.includes('/') && <small>{p.name}</small>}
              </button>
            ))}
          </div>
        </>
      )}
      {q && !data && <p>{error || '搜索中…'}</p>}
      {data && (
        <>
          {data.partial && <p>仅检索了已收录的范围</p>}
          {entry && (data.exact_total ?? 0) > 1 && <p>有多个同名符号，请按来源选择。</p>}
          {!rows.length && !local.length && <p>{entry ? '未找到可核实的全局 main 函数' : '当前范围未找到匹配项'}</p>}
          <PlaceList nodes={rows} choose={choose} locate={locate} />
          {(!entry || offset > 0 || (data.exact_total ?? 0) > data.nodes.length) && (
            <Pages page={data} offset={offset} step={data.nodes.length} go={(next) => {
              go(next);
              remember?.({ q, offset: next });
            }} />
          )}
        </>
      )}
    </>
  );
}

export function PlaceList({ nodes, choose, locate }: {
  nodes: Place[]; choose: (p: Place) => void; locate?: (p: Place) => void;
}) {
  const labels = captions(nodes);
  return (
    <>
      {nodes.map((p, i) => {
        const row = { p, unit: p.unit && labels[i], select: () => choose(p) };
        if (!locate || !p.trail || p.expandable || !['function', 'method'].includes(p.kind))
          return <PlaceRow key={p.id} {...row} />;
        return (
          <div key={p.id} className="search-hit">
            <PlaceRow {...row} locate={() => locate(p)} />
            <button title="打开关系图" aria-label={'关系图 ' + placeName(p)} onClick={row.select}>
              <Icon name="关系图" />关系图
            </button>
          </div>
        );
      })}
    </>
  );
}
interface InspectorProps extends Scope {
  view: string;
  inspection?: 'neighbors' | 'impact';
  place?: Place;
  truncated?: boolean;
  definitions?: MapData['definitions'];
  link?: Link;
  links: Link[];
  names: Map<string, Place>;
  open: (e: Evidence) => void;
  select: (id?: string, edge?: string) => void;
  side?: 'A' | 'B';
  spotlight?: 'in' | 'out';
  neighbors: (direction: 'in' | 'out') => void;
  expand: () => void;
  path: () => void;
  impact: () => void;
}
export function Inspector({
  view,
  inspection,
  place,
  definitions,
  truncated,
  link,
  links,
  names,
  pair,
  project,
  open,
  select,
  expand,
  neighbors,
  spotlight,
  side,
  path,
  impact,
}: InspectorProps) {
  const fact = place ?? link;
  if (!fact) return null;
  const points = [
    ['a', fact.before, pair.a],
    ['b', fact.after, pair.b],
  ] as const;
  const origins = (['a', 'b'] as const).flatMap((side) =>
    (definitions?.[side] ?? []).map((item) => ({ side, item })),
  );
  const sameFile = fact.before && fact.before.path === fact.after?.path && fact.before.sha256 === fact.after.sha256;
  const evidence =
    pair.a && sameFile && !place?.expandable && fact.change === 'modified' ? place?.change_evidence : undefined;
  const reasons = [
    evidence?.includes('compiled') && '编译指纹变化',
    evidence?.includes('relations') && '关系变化',
  ].filter(Boolean);
  const connected = place ? links.filter((l) => l.source === place.id || l.target === place.id) : [];
  const calls = connected.filter((l) => l.kind === 'direct' || l.kind === 'virtual');
  const preview = place && (!place.expandable || place.kind === 'file') &&
    (side === 'A' && pair.a ? place.before : place.after ?? place.before);
  const direction = spotlight ? spotlight === 'in' ? '调用者' : '被调者' : '邻接';
  const focusedCalls = spotlight && place ? calls.filter((l) =>
    (spotlight === 'in' ? l.target : l.source) === place.id) : inspection === 'neighbors' && place ? connected : undefined;
  const otherRelations = focusedCalls ? connected.filter((l) => !focusedCalls.includes(l)) : connected;
  const source = preview && place && (
    <>
      {(place.conflict || place.context_variant) && <small>代表位置 · 存在多份定义</small>}
      <SourcePreview side={side} input={place} pair={pair} project={project} open={open} />
    </>
  );
  function relationRows(rows: Link[]) {
    return rows.map((l) => {
      const incoming = l.target === place?.id;
      const peer = names.get(incoming ? l.source : l.target);
      return (
        <button className="row" key={linkId(l)} onClick={() => select(undefined, linkId(l))}>
          {inspection && place
            ? l.source === l.target ? '↻ 自调用' : (incoming ? '← ' : '→ ') + placeName(peer)
            : <>{placeName(names.get(l.source))} → {placeName(names.get(l.target))}</>}
          <small>
            {relations[l.kind] ?? l.kind}　{callChange(l)}
          </small>
        </button>
      );
    });
  }
  function endpoint(id: string) {
    const node = names.get(id);
    const define = node && !node.expandable && ['function', 'method'].includes(node.kind) && (node.before || node.after);
    return <button onClick={() => select(id)}>{placeName(node)}{define && <small>看定义</small>}</button>;
  }
  const aggregate = link && (names.get(link.source)?.expandable || names.get(link.target)?.expandable);
  return (
    <>
      {place && <h2>{inspection ? place.name : symbolLabel(place)}</h2>}
      {inspection && place?.signature && place.signature !== place.name && (
        <details className="breakdown"><summary>签名</summary>{place.signature}</details>
      )}
      {place?.unit && <small>编译单元 · {place.unit}</small>}
      {link && (
        <h2>
          {endpoint(link.source)} → {endpoint(link.target)}
        </h2>
      )}
      <p>
        {relations[fact.kind] ?? kinds[fact.kind] ?? fact.kind}　
        <b className={fact.change}>{link ? callChange(link) : changes[fact.change]}</b>
      </p>
      {place && !inspection && (
        <div className="actions inspect-actions">
          {place.expandable && <button onClick={expand}>展开 · {place.count} 个符号</button>}
          {(!place.expandable || calls.some((l) => l.target === place.id)) && (
            <button
              aria-pressed={spotlight === 'in'}
              title={spotlight === 'in' ? '退出聚焦' : '聚焦调用者'}
              onClick={() => neighbors('in')}
            >调用者</button>
          )}
          {(!place.expandable || calls.some((l) => l.source === place.id)) && (
            <button
              aria-pressed={spotlight === 'out'}
              title={spotlight === 'out' ? '退出聚焦' : '聚焦被调者'}
              onClick={() => neighbors('out')}
            >被调者</button>
          )}
          {place.expandable ? (
            !!calls.length && <small>当前层</small>
          ) : (
            <>
              <button onClick={expand}>邻接</button>
              <button onClick={path}>查路径</button>
              <button onClick={impact}>影响</button>
            </>
          )}
        </div>
      )}
      {focusedCalls && (
        <section aria-label={direction + '关系'}>
          <h3>{!inspection && direction + ' · '}{focusedCalls.length} 条关系</h3>
          {focusedCalls.length ? relationRows(focusedCalls) : <small>{inspection ? '当前图层未收录相邻关系' : '当前图层暂无对应调用'}</small>}
        </section>
      )}
      {link && <Sites key={linkId(link)} view={view} link={link} project={project} pair={pair} open={open} />}
      {source && (focusedCalls ? (
        <details className="breakdown">
          <summary>{place?.kind === 'file' ? '文件源码' : '定义源码'}</summary>
          {source}
        </details>
      ) : source)}
      {place?.kind === 'file' && !preview && <small>文件暂无可核对的源码位置</small>}
      {reasons.length > 0 && <small>文件未改 · {reasons.join(' · ')}</small>}
      {fact.profiles.length > 4 ? (
        <details className="breakdown">
          <summary>{fact.profiles.length} 个构建配置</summary>
          <small>{fact.profiles.join(' / ')}</small>
        </details>
      ) : (
        <small>{fact.profiles.join(' / ')}</small>
      )}
      {place && (
        <>
          {!place.expandable && (place.conflict || place.context_variant) && (
            <p>
              {place.context_variant ? '编译上下文差异 · 待核验' : '定义差异'}
              {!origins.length && <small>可在邻接中核对来源</small>}
            </p>
          )}
          {!!origins.length && (
            <details className="breakdown">
              <summary>
                查看来源 · {truncated && '已显示 '}
                {origins.length} 条定义记录
              </summary>
              {origins.map(({ side, item }, i) => (
                <button
                  className="row"
                  key={i}
                  onClick={() => open({ before: side === 'a' ? item : null, after: side === 'b' ? item : null })}
                >
                  {side.toUpperCase()} · {item.profile} <code>{item.variant}</code>
                  <small>{locationText(item)}</small>
                  <small>
                    {item.units} 个编译单元 · 例如 {item.example}
                  </small>
                </button>
              ))}
            </details>
          )}
          {!!place.unknown && <p>未解析目标 · {place.unknown}</p>}
          {place.distance != null && <p>{place.distance ? '静态距离 · ' + place.distance + ' 跳' : '起点'}</p>}
        </>
      )}
      {link && (
        <>
          <p>
            {['direct', 'virtual'].includes(link.kind) ? '调用位置数' : '位置数'}　{pair.a && 'A ' + link.before_count + ' → '}B {link.after_count}
          </p>
          {!!link.added_profiles.length && <small>新增 · {link.added_profiles.join(' / ')}</small>}
          {!!link.removed_profiles.length && <small>移除 · {link.removed_profiles.join(' / ')}</small>}
          {aggregate && <p>聚合关系 · 位置按配置列出</p>}
        </>
      )}
      {!preview && !aggregate && !place?.expandable && (
        <>
          <h3>
            <Icon name="来源" /> {origins.length ? '代表位置' : link && ['direct', 'virtual'].includes(link.kind) ? '代表调用位置' : '来源'}
          </h3>
          {points.map(
            ([side, anchor, sha]) =>
              sha && (
                <div key={side}>
                  {anchor ? (
                    <button
                      className="row"
                      onClick={() =>
                        open({ before: side === 'a' ? anchor : null, after: side === 'b' ? anchor : null })
                      }
                    >
                      {side.toUpperCase()} · {sha.slice(0, 8)}
                      <small>{locationText(anchor)}</small>
                    </button>
                  ) : (
                    <small>{side.toUpperCase()} · 暂无位置</small>
                  )}
                </div>
              ),
          )}
          {pair.a && fact.before && fact.after && (
            <button className="diff-link" onClick={() => open(fact)}>
              源码 Diff
            </button>
          )}
        </>
      )}
      {!!otherRelations.length && (focusedCalls ? (
        <details className="breakdown">
          <summary>其他关系 · {otherRelations.length}</summary>
          {relationRows(otherRelations)}
        </details>
      ) : (
        <>
          <h3>关系 · {otherRelations.length}</h3>
          {relationRows(otherRelations)}
        </>
      ))}
    </>
  );
}
