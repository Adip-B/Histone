import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const css = readFileSync(new URL('../src/styles/tokens.css', import.meta.url), 'utf8');

/** The values set by every block with this exact opening line. */
function valuesIn(opening) {
  const blocks = css.split(`${opening}\n`).slice(1);
  const text = blocks.map((block) => block.split(/^ *\}$/m)[0]).join('\n');
  return Object.fromEntries([...text.matchAll(/(--[\w-]+): ([^;]+);/g)].map(([, name, value]) => [name, value]));
}

const light = valuesIn(':root {');
const system = valuesIn(`  :root:not([data-theme='light']) {`);
const chosen = valuesIn(`:root[data-theme='dark'] {`);

test('dark looks the same whether macOS or Settings asks for it', () => {
  assert.ok(Object.keys(system).length > 40);
  assert.deepEqual(chosen, system);
});

const ACCENTS = ['graphite', 'blue', 'indigo', 'emerald', 'amber', 'mono'];

/**
 * The color of `name` with everything that belongs to a theme and an accent, as linear light.
 * A number as the accent is the hue of one's own color.
 */
function linearRgb(theme, accent, name) {
  const isOwn = typeof accent === 'number';
  const values = {
    ...light,
    ...(theme === 'dark' && chosen),
    ...valuesIn(`:root[data-accent='${isOwn ? 'custom' : accent}'] {`),
    ...(isOwn && { '--custom-hue': String(accent) }),
  };
  let color = values[name];
  while (/var\(/.test(color)) color = color.replace(/var\((--[\w-]+)\)/g, (_, inner) => values[inner]);

  if (color.startsWith('#')) {
    const hex = color.length === 4 ? color.replace(/\w/g, '$&$&') : color;
    return [1, 3, 5].map((at) => {
      const value = parseInt(hex.slice(at, at + 2), 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
  }
  const [, lightness, strength, times = 1, hue] = color
    .match(/^oklch\(([\d.]+) (?:calc\()?([\d.]+)(?: \* ([\d.]+)\))? ([\d.]+)/)
    .map(Number);
  const chroma = strength * (Number.isNaN(times) ? 1 : times);
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

/** Contrast of two opaque colors, from 1 to 21. */
function contrast(theme, accent, ...names) {
  const [low, high] = names
    .map((name) => {
      const [r, g, b] = linearRgb(theme, accent, name).map((value) => Math.min(1, Math.max(0, value)));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    })
    .sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
}

test('text is easy to read with every accent', () => {
  const pairs = [
    ['--on-solid', '--accent'],
    ['--text', '--ground'],
    ['--text-2', '--ground'],
    ['--text-3', '--ground'],
    ['--text-3', '--popover'],
    ['--good', '--ground'],
    ['--danger', '--ground'],
    ['--accent', '--ground'],
    ['--term-foreground', '--term-background'],
    ['--term-red', '--term-background'],
    ['--term-green', '--term-background'],
    ['--term-yellow', '--term-background'],
    ['--term-blue', '--term-background'],
  ];
  for (const theme of ['light', 'dark']) {
    const hues = Array.from({ length: 36 }, (_, index) => index * 10);
    for (const accent of [...ACCENTS, ...hues]) {
      for (const pair of pairs) {
        const ratio = contrast(theme, accent, ...pair);
        assert.ok(ratio >= 4.5, `${pair.join(' on ')}, ${accent}, ${theme}: ${ratio.toFixed(2)}`);
      }
    }
  }
});
