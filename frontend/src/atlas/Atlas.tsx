import Icon from './Icon';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Denied, local, useQuery, type Versions, type Version, type Pair } from './query';
import { Pages } from './Evidence';
import Workspace from './Workspace';
import type { Camera } from './Canvas';
import './atlas.css';

const root = document.getElementById('root')!;
const params = new URLSearchParams(location.search);
const initial = {
  a: params.get('a') || undefined,
  b: params.get('b') || '',
  profile: params.get('profile') || undefined,
  focus: params.get('focus') || undefined,
};
const brief = (v: Version) =>
  [v.refs[0]?.replace(/^(refs\/)?(heads|tags)\//, ''), v.sha.slice(0, 7)].filter(Boolean).join(' · ');
function coverage(v: Version) {
  return v.profiles
    .map((p) => {
      const contexts = p.context_variants ?? 0;
      const other = p.conflicts - contexts;
      const state = { ready: '就绪', partial: '部分', failed: '失败' }[p.state] ?? p.state;
      return [
        `${p.name} ${p.done}/${p.total} ${state}`,
        contexts > 0 && `编译上下文差异 ${contexts} 项`,
        other > 0 && `定义差异 ${other} 项`,
        p.reason,
      ]
        .filter(Boolean)
        .join(' · ');
    })
    .join('\n');
}
function VersionList({ pick, side, close }: { pick: (value: string) => void; side: string; close: () => void }) {
  const [offset, go] = useState(0),
    [q, search] = useState('');
  const { data, error } = useQuery<Versions>({ op: 'versions', offset, q, limit: 30 });
  const { mrSha, mrTitle } = root.dataset;
  const mrLabel = mrSha && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(mrSha)
    ? mrTitle?.replace(/\s+/g, ' ').trim()
    : undefined;
  const versions = (data?.versions ?? []).map(({ sha, subject }) => ({
    sha,
    label: (sha === mrSha && mrLabel) || subject.replace(/\s+/g, ' ').trim() || '无标题提交',
  }));
  const titleCounts = new Map<string, number>();
  for (const { label } of versions) titleCounts.set(label, (titleCounts.get(label) ?? 0) + 1);
  return (
    <section className="floating" role="dialog" aria-label={'选择版本 ' + side}>
      <div className="bar">
        <input
          type="search"
          autoFocus
          placeholder="提交、分支或标签"
          aria-label="检索版本"
          value={q}
          onChange={(e) => {
            go(0);
            search(e.target.value);
          }}
        />
        <button onClick={close}>关闭</button>
      </div>
      {!data ? (
        <p>{error || '读取版本…'}</p>
      ) : (
        <>
          {!data.versions.length && <p>暂无匹配的提交</p>}
          {versions.map(({ sha, label }) => (
            <button className="row version-option" key={sha} title={label + ' · ' + sha.slice(0, 8)} onClick={() => pick(sha)}>
              <span>{label}</span>
              {titleCounts.get(label)! > 1 && <code>{sha.slice(0, 8)}</code>}
            </button>
          ))}
          <Pages page={data} offset={offset} step={data.versions.length} go={go} />
        </>
      )}
    </section>
  );
}
function projectBack() {
  try {
    return root.dataset.back ? local(root.dataset.back).href : undefined;
  } catch {
    return undefined;
  }
}
type Selection = Pair & { focus?: string };
function Project({
  choice,
  choose,
  dark,
  toggle,
}: {
  choice: Selection;
  choose: (pair: Selection) => void;
  dark: boolean;
  toggle: () => void;
}) {
  const profileFocus = useRef<string | undefined>(choice.focus);
  const [menu, setMenu] = useState<'a' | 'b'>();
  const [graph, setGraph] = useState(params.get('layout') === 'graph');
  const [graphView, setGraphView] = useState<'files' | 'functional'>(params.get('view') === 'functional' ? 'functional' : 'files');
  const [cameras] = useState<Record<'files' | 'functional', Camera>>(() => ({
    files: { positions: new Map() }, functional: { positions: new Map() },
  }));
  const [trigger, saveTrigger] = useState<HTMLButtonElement>();
  function open(side: 'a' | 'b', button: HTMLButtonElement) {
    saveTrigger(button);
    setMenu(side);
  }
  function close() {
    setMenu(undefined);
    trigger?.focus();
  }
  const b = useQuery<Versions>({ op: 'versions', b: choice.b || undefined, limit: 1 });
  const target = b.data?.versions[0];
  const a = useQuery<Versions>(
    choice.a && choice.a !== 'empty' && target ? { op: 'versions', b: choice.a } : null,
    b.data?.project,
  );
  const base = a.data?.versions[0];
  const back = projectBack();
  useEffect(() => {
    if (target && !choice.b) choose({ ...choice, b: target.sha });
  }, [target, choice, choose]);
  const pair = { a: choice.a, b: choice.b, profile: choice.profile };
  const error = b.error || a.error;
  const ready = target && target.sha === choice.b && (!choice.a || choice.a === 'empty' || base);
  const profiles = new Set([...(target?.profiles ?? []), ...(base?.profiles ?? [])].map((p) => p.name));
  function switchTo(next: Pair) {
    choose(next);
    if (menu) close();
  }
  const project = root.dataset.project || b.data?.name;
  return (
    <>
      <header className="bar heading">
        {back && (
          <a aria-label="返回项目" href={back}>
            <Icon name="返回" />
          </a>
        )}
        {project && (
          <span className="project" title={project}>
            {project}　/
          </span>
        )}
        <strong>代码地图</strong>
        <div className={'versions' + (choice.a ? ' compare' : '')}>
          {choice.a && (
            <>
              <button onClick={(e) => open('a', e.currentTarget)} aria-label="选择版本 A" title={choice.a}>
                <Icon name="版本" /> A{' '}
                <span>{base ? brief(base) : choice.a === 'empty' ? '空集' : choice.a.slice(0, 8)}</span>
                <Icon name="下拉" />
                <code>{choice.a === 'empty' ? '空集' : choice.a.slice(0, 6)}</code>
              </button>
              <button
                disabled={choice.a === 'empty'}
                onClick={() => switchTo({ ...pair, b: choice.a!, a: choice.b })}
                title="交换版本"
                aria-label="交换版本"
              >
                <Icon name="交换" />
              </button>
            </>
          )}
          <button onClick={(e) => open('b', e.currentTarget)} aria-label="选择版本 B" title={choice.b}>
            <Icon name="版本" />
            {choice.a ? 'B ' : ''}
            <span>{target ? brief(target) : choice.b.slice(0, 8) || '选择提交'}</span>
            <Icon name="下拉" />
            <code>{choice.b.slice(0, 6) || '提交'}</code>
          </button>
          {choice.a ? (
            <button onClick={() => switchTo({ ...pair, a: undefined })}>退出比较</button>
          ) : (
            <button disabled={!target} onClick={() => switchTo({ ...pair, a: target?.parents[0] || 'empty' })}>
              比较
            </button>
          )}
          {target && (
            <select
              aria-label="构建配置"
              value={pair.profile || ''}
              onChange={(e) =>
                choose({ ...pair, focus: profileFocus.current, profile: e.target.value || undefined })
              }
            >
              <option value="">全部配置</option>
              {pair.profile && !profiles.has(pair.profile) && (
                <option value={pair.profile}>{pair.profile} · 未收录</option>
              )}
              {[...profiles].map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
          )}
        </div>
        <span className="space" />
        <button aria-label="切换主题" title="切换主题" onClick={toggle}>
          <Icon name={dark ? '亮色' : '主题'} />
        </button>
      </header>
      {ready && b.data ? (
        <Workspace
          key={JSON.stringify(choice)}
          rootCamera={cameras[graphView]}
          graphView={graphView}
          setGraphView={setGraphView}
          project={b.data.project}
          projectName={project || b.data.project}
          graph={graph}
          setGraph={setGraph}
          pair={pair}
          focus={choice.focus}
          initialView={params.get('view') === 'source' ? 'source' : 'functional'}
          profileFocus={profileFocus}
          dark={dark}
          coverage={[base && 'A · ' + coverage(base), 'B · ' + coverage(target)].filter(Boolean).join('\n\n')}
        />
      ) : (
        <div className="empty" role="status">
          {error || (b.data && !target ? '暂无已建图的提交' : '读取版本…')}
          {b.error && choice.a && choice.a !== 'empty' && (
            <button onClick={() => switchTo({ b: choice.a! })}>只看 A</button>
          )}
          {a.error && <button onClick={() => switchTo({ b: choice.b })}>只看 B</button>}
        </div>
      )}
      {menu && (
        <div
          className="veil"
          onClick={(e) => {
            if (e.target === e.currentTarget) close();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              close();
            }
          }}
        >
          <VersionList
            key={menu}
            side={menu.toUpperCase()}
            close={close}
            pick={(sha) => switchTo({ ...pair, [menu]: sha })}
          />
        </div>
      )}
    </>
  );
}

export default function Atlas() {
  const [choice, choose] = useState<Selection>(initial);
  const [dark, setDark] = useState(
    () =>
      document.documentElement.classList.contains('gl-dark') || matchMedia('(prefers-color-scheme: dark)').matches,
  );
  const [blocked, block] = useState<string>();
  const deny = useCallback((side?: string) => block(side || 'both'), []);
  useEffect(() => {
    document.documentElement.lang = 'zh-CN';
    document.title = '代码地图 · CodeWeave';
    const url = new URL(location.href);
    for (const key of ['a', 'b', 'profile', 'focus'] as const) {
      const value = choice[key];
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }

    history.replaceState(null, '', url);
  }, [choice]);
  function retry(b: string) {
    choose({ b });
    block(undefined);
  }
  return (
    <Denied.Provider value={deny}>
      <div className={'atlas' + (dark ? ' night' : '')}>
        {blocked ? (
          <div className="empty" role="alert">
            <p>访问权限已变化，地图和源码已关闭。</p>
            {choice.a && choice.a !== 'empty' && blocked !== 'a' && (
              <button onClick={() => retry(choice.a!)}>重新核验 A</button>
            )}
            {blocked !== 'b' && <button onClick={() => retry(choice.b)}>重新核验 B</button>}
            <button onClick={() => location.reload()}>重新加载</button>
          </div>
        ) : (
          <Project choice={choice} choose={choose} dark={dark} toggle={() => setDark(!dark)} />
        )}
      </div>
    </Denied.Provider>
  );
}
