import { useLayoutEffect, useRef, useState } from 'react';

/** Hold the last rendered value only while its surface is visibly leaving. */
export function useMotionPresence<T>(value: T | null) {
  const [retained, setRetained] = useState(value);
  const ref = useRef<HTMLDivElement>(null);
  const leaving = value === null;
  if (!leaving && value !== retained) setRetained(value);

  useLayoutEffect(() => {
    if (!leaving || retained === null) return;
    const finish = () => setRetained(null);
    const animations = ref.current?.getAnimations?.() ?? [];
    if (!animations.length) { finish(); return; }
    let active = true;
    void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
      if (active) finish();
    });
    return () => { active = false; };
  }, [leaving, retained]);

  return { ref, leaving, displayed: value ?? retained };
}
