import { Resvg } from '@resvg/resvg-js';
import { resolve } from 'node:path';

import { MARK_PATHS } from '~/mark';
import type { Card } from '~/seo';

const W = 1200;
const H = 630;
const X = 64;
/** The title keeps to the dim half; the lit strand runs down the middle. */
const TITLE_WIDTH = W / 2 - X - 48;
const PAPER = '#0d0d0e';
const CABLE = '#424245';
const LIGHT = '#ecebe7';
const SIGNAL = '#e9754d';
const MUTED = '#8f8d89';

// Resolved from the working directory, the repository root in every build: the bundler moves this
// module, so a path relative to import.meta.url would not find the fonts.
const FONTS = ['Outfit-Medium', 'GeistMono-Regular'].map((name) =>
  resolve('src/og/fonts', `${name}.ttf`),
);

const esc = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const resvg = (svg: string, width: number) =>
  new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: {
      fontFiles: FONTS,
      loadSystemFonts: false,
      defaultFontFamily: 'Outfit',
    },
  });

const tracking = (size: number) => -0.03 * size;

/** A title line's drawn width, measured by the renderer rather than guessed. */
const widthOf = (text: string, size: number) =>
  resvg(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W * 2}" height="${size * 2}"><text x="0" y="${size}" font-family="Outfit" font-weight="500" font-size="${size}" letter-spacing="${tracking(size)}">${esc(text)}</text></svg>`,
    W * 2,
  ).getBBox()?.width ?? 0;

/** Words into lines no wider than the title column, at the largest size that keeps to three. */
function wrap(text: string) {
  const sizes = [72, 64, 56, 50];
  let lines: string[] = [];
  let size = 0;
  for (size of sizes) {
    lines = text.split(' ').reduce<string[]>((rows, word) => {
      const last = rows.at(-1);
      return last !== undefined &&
        widthOf(`${last} ${word}`, size) <= TITLE_WIDTH
        ? [...rows.slice(0, -1), `${last} ${word}`]
        : [...rows, word];
    }, []);
    if (lines.length <= 3) break;
  }
  return { size, lines };
}

const channels = (hex: string) =>
  [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16));

const mix = (from: string, to: string, amount: number) => {
  const a = channels(from);
  const b = channels(to);
  return `rgb(${a.map((value, i) => Math.round(value + ((b[i] ?? value) - value) * amount)).join(',')})`;
};

/**
 * The hero's field held still (op-field.tsx, 'fall' lit on the right): vertical lines thinning left
 * to right, rippling faster as they descend, dim behind the text and lit past the orange strand.
 */
function field() {
  const spacing = 16;
  const count = Math.ceil(W / spacing) + 2;
  const signal = Math.round(W / 2 / spacing) + 1;
  const turns = 22 * (H / 700);
  const amplitude = spacing * 0.45;

  return Array.from({ length: count }, (_, line) => {
    const rest = (line - 1) * spacing;
    const points = Array.from({ length: Math.ceil(H / 5) + 3 }, (_, i) => {
      const y = (i - 1) * 5;
      const x = rest + amplitude * Math.sin((y / H) ** 2 * turns);
      return `${i ? 'L' : 'M'}${x.toFixed(1)} ${y}`;
    }).join('');
    const lit = Math.min(1, Math.max(0, (rest - W / 2 + 32) / 64));
    const stroke =
      line === signal ? SIGNAL : mix(CABLE, LIGHT, 0.08 + 0.55 * lit);
    const opacity = line === signal ? 1 : 0.35 + 0.65 * lit;

    return `<path d="${points}" fill="none" stroke="${stroke}" stroke-opacity="${opacity.toFixed(2)}" stroke-width="${(3.2 - 2.6 * (line / count)).toFixed(2)}"/>`;
  }).join('');
}

const FIELD = field();

/**
 * The card, as public/og.png was drawn: the mark and name, the title in Outfit, a tracked mono line
 * with the address, all in the dim half of the field.
 */
export function renderCard({ label, title }: Card) {
  const { size, lines } = wrap(title);
  const leading = Math.round(size * 1.0);
  const mark = 34;
  // Laid out as one block, centred on the card whether the title takes one line or three.
  const block = mark + 56 + size * 0.72 + (lines.length - 1) * leading + 52;
  const top = Math.round((H - block) / 2);
  const firstBaseline = top + mark + 56 + Math.round(size * 0.72);
  const labelBaseline = firstBaseline + (lines.length - 1) * leading + 52;
  const tspans = lines
    .map(
      (line, i) =>
        `<tspan x="${X}" y="${firstBaseline + i * leading}">${esc(line)}</tspan>`,
    )
    .join('');
  const footer = `${label} · leader0`.toUpperCase();

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect width="${W}" height="${H}" fill="${PAPER}"/>
  ${FIELD}
  <g transform="translate(${X - 0.18 * mark} ${top}) scale(${mark / 100})">${MARK_PATHS}</g>
  <text x="${X + mark * 0.66 + 18}" y="${top + mark * 0.78}" font-family="Outfit" font-weight="500" font-size="30" letter-spacing="-0.6" fill="${LIGHT}">leader0</text>
  <text font-family="Outfit" font-weight="500" font-size="${size}" letter-spacing="${tracking(size)}" fill="${LIGHT}">${tspans}</text>
  <text x="${X}" y="${labelBaseline}" font-family="Geist Mono" font-size="16" letter-spacing="1.6" fill="${MUTED}">${esc(footer)}</text>
</svg>`;

  return resvg(svg, W).render().asPng();
}
