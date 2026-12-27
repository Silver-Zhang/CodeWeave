import type { Place } from './query';

const symbols = {
  unchanged: '',
  added: 'M7.6 12h8.8M12 7.6v8.8',
  removed: 'M7.6 12h8.8',
  modified: 'M12 7.4 16.6 16H7.4Z',
  moved: 'M8 16l8-8m-7 0h7v7',
  unknown: 'M9 9.6a3 3 0 1 1 5 2.2c-1.2.9-2 1.2-2 2.2M12 16.8v.1',
};

export default function NodeMark({ change }: { change: Place['change'] }) {
  return (
    <svg className={`orb mark-${change}`} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      {symbols[change] && <path d={symbols[change]} />}
    </svg>
  );
}
