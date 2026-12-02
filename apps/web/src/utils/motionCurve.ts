/** Unit step response, mass 1. Normalize the last sample to the resting state. */
export function sampleSpring(stiffness: number, damping: number, duration: number, segments = 40): number[] {
  const decay = damping / 2;
  const discriminant = stiffness - decay ** 2;
  return Array.from({ length: segments + 1 }, (_, index) => {
    if (index === segments) return 1;
    const t = index / segments * duration / 1000;
    const w = Math.sqrt(Math.abs(discriminant));
    const remaining = Math.abs(discriminant) < 1e-8 ? 1 + decay * t
      : discriminant > 0 ? Math.cos(w * t) + decay / w * Math.sin(w * t)
        : Math.cosh(w * t) + decay / w * Math.sinh(w * t);
    return Number((1 - Math.exp(-decay * t) * remaining).toFixed(5));
  });
}

export function springCSS(samples: number[]): string {
  return `linear(${samples.join(', ')})`;
}
