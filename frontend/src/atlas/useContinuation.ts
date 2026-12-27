import { useEffect, type RefObject } from 'react';

// A visible button remains a keyboard fallback. Only prefetch near the
// end of a scrollable list, and disconnect when its branch unmounts.
export default function useContinuation(
  ref: RefObject<HTMLButtonElement | null>, ready: boolean, load: (value: boolean) => void,
  directory = false,
) {
  useEffect(() => {
    const sentinel = ref.current;
    const root = sentinel?.closest('.tree-map');
    if (!ready || !sentinel || !root || !window.IntersectionObserver) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting && sentinel.isConnected && (directory || root.scrollHeight > root.clientHeight))
        load(true);
    }, { root, rootMargin: '0px 96px 480px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [ready, load, ref, directory]);
}
