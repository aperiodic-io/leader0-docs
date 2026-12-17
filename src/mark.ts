// leader0's mark, drawn as leader0.com draws it (aperiodic-io/frontend, apps/leader0/src/leaderzero/_components/logo.tsx).
const CABLE = '#8a8a8f';
const SIGNAL = '#e9754d';

const smoothstep = (a: number, b: number, value: number) => {
  const x = Math.min(1, Math.max(0, (value - a) / (b - a)));

  return x * x * (3 - 2 * x);
};

/**
 * Four strands of unlit cable and one lit one, thinning left to right, each
 * taking the same bend a little later than the last: Riley's Fall reduced to
 * one wave. Drawn in a 100-unit box.
 */
const STRANDS = [
  { x: 18, width: 11, color: CABLE },
  { x: 36, width: 9.5, color: SIGNAL },
  { x: 54, width: 8, color: CABLE },
  { x: 72, width: 6.5, color: CABLE },
].map((strand, index) => {
  const centre = 0.38 + 0.08 * index;
  const points = Array.from({ length: 45 }, (_, i) => {
    const y = 6 + i * 2;
    const dx = 12 * smoothstep(centre - 0.2, centre + 0.2, (y - 6) / 88);

    return `${i ? 'L' : 'M'}${(strand.x + dx).toFixed(2)} ${y}`;
  });

  return { ...strand, d: points.join('') };
});

/** The mark's strands as SVG paths in its 100-unit box, for the tab icon and the social cards. */
export const MARK_PATHS = STRANDS.map(
  (strand) =>
    `<path d="${strand.d}" fill="none" stroke="${strand.color}" stroke-width="${strand.width}"/>`,
).join('');
