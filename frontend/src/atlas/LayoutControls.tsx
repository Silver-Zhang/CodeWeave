import { useEffect, useRef, useState } from 'react';
import Icon from './Icon';
import { DEFAULT_LAYOUT, type LayoutSettings } from './islands';

const storageKey = 'codeweave.atlas.layout.v1';
const fields = [['spacing', '簇间距'], ['cohesion', '聚合度'], ['separation', '节点间距']] as const;

export function readLayout(): LayoutSettings {
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey) || 'null');
    if (stored && fields.every(([k]) => Number.isInteger(stored[k]) && stored[k] >= 0 && stored[k] <= 100)) {
      const { spacing, cohesion, separation } = stored;
      return { spacing, cohesion, separation };
    }
  } catch { /* Storage may be unavailable. */ }
  return DEFAULT_LAYOUT;
}

export default function LayoutControls({ settings, onChange, motion, onMotionChange, showSliders = true }: {
  motion: boolean; onMotionChange: (enabled: boolean) => void; showSliders?: boolean;
  settings: LayoutSettings; onChange: (value: LayoutSettings, reset: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(settings);
  const tools = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    function outside(e: PointerEvent) {
      if (!tools.current?.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  function commit(value: LayoutSettings, reset = false) {
    if (!reset && fields.every(([k]) => value[k] === settings[k])) return;
    onChange(value, reset);
    try { localStorage.setItem(storageKey, JSON.stringify(value)); } catch { /* Keep the session preference. */ }
  }

  return (
    <div className="layout-tools" ref={tools}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
      onKeyDown={e => {
        if (open && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
          toggle.current?.focus();
        }
      }}>
      <button ref={toggle} title="布局" aria-label="布局" aria-expanded={open}
        onClick={() => { setDraft(settings); setOpen(!open); }}>
        <Icon name="布局" />
      </button>
      {open && (
        <div className="layout-panel" role="group" aria-label="布局">
          <button type="button" className="layout-motion" role="switch" aria-checked={motion}
            onClick={() => onMotionChange(!motion)}>
            动态效果
          </button>
          {showSliders && <div className="bar">
            <strong>布局</strong>
            <button onClick={() => { setDraft(DEFAULT_LAYOUT); commit(DEFAULT_LAYOUT, true); }}>恢复默认</button>
          </div>}
          {showSliders && fields.map(([key, label]) => (
            <label key={key}>
              {label}<span>{draft[key]}</span>
              <input type="range" min={0} max={100} step={1} aria-label={label} value={draft[key]}
                onChange={e => setDraft({ ...draft, [key]: e.currentTarget.valueAsNumber })}
                onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
                onPointerUp={() => commit(draft)}
                onPointerCancel={() => setDraft(settings)}
                onKeyUp={() => commit(draft)}
                onBlur={() => commit(draft)} />
            </label>
          ))}
        </div>
      )}
    </div>
  );
}
