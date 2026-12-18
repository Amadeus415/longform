import { useEffect, useRef, useState } from "react";

/** Slide the top bar away while scrolling down, bring it back on the way up (rAF-throttled). */
export function useHideOnScroll(): boolean {
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    let last = window.scrollY;
    let raf = 0;
    const update = () => {
      raf = 0;
      const y = Math.max(0, window.scrollY);
      const delta = y - last;
      if (y < 44) setHidden(false);
      else if (delta > 8) setHidden(true);
      else if (delta < -8) setHidden(false);
      if (Math.abs(delta) > 8) last = y;
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener("scroll", onScroll);
    };
  }, []);
  return hidden;
}

/** Pull down from the very top to refresh, like a native feed. */
export function usePullToRefresh(refresh: () => Promise<void>): { height: number; spinning: boolean } {
  const [height, setHeight] = useState(0);
  const [spinning, setSpinning] = useState(false);
  const start = useRef<number | null>(null);
  const latest = useRef(refresh);
  latest.current = refresh;
  useEffect(() => {
    const onStart = (e: TouchEvent) => {
      start.current = window.scrollY <= 0 && !document.documentElement.classList.contains("sheet-open") ? e.touches[0].clientY : null;
    };
    const onMove = (e: TouchEvent) => {
      if (start.current === null) return;
      const dy = e.touches[0].clientY - start.current;
      setHeight(dy > 0 ? Math.min(72, dy * 0.45) : 0);
    };
    const onEnd = () => {
      if (start.current === null) return;
      start.current = null;
      setHeight((h) => {
        if (h >= 56) {
          setSpinning(true);
          latest.current().finally(() => {
            setSpinning(false);
            setHeight(0);
          });
          return 48;
        }
        return 0;
      });
    };
    window.addEventListener("touchstart", onStart, { passive: true });
    window.addEventListener("touchmove", onMove, { passive: true });
    window.addEventListener("touchend", onEnd);
    return () => {
      window.removeEventListener("touchstart", onStart);
      window.removeEventListener("touchmove", onMove);
      window.removeEventListener("touchend", onEnd);
    };
  }, []);
  return { height, spinning };
}
