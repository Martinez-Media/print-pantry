import type { CatalogFile, ModelColor, PrintSettings } from '@print-pantry/contracts';

export function modelName(file: CatalogFile) {
  return file.name.replace(/\.(stl|3mf)$/i, '').replace(/[_+]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2').replace(/(\D)(\d+)/g, '$1 $2').replace(/\s+/g, ' ').trim();
}

export function modelGroups(files: CatalogFile[]) {
  const groups = new Map<string, CatalogFile[]>();
  for (const file of files) {
    if (!file.available || !file.printVersion || file.fileType !== 'mesh') continue;
    const key = `${file.variant ?? ''}:${modelName(file).toLowerCase().replace(/\s+(painted|colou?red)$/i, '')}`;
    const group = groups.get(key) ?? [];
    group.push(file);
    groups.set(key, group);
  }
  return [...groups.values()].map(group => group.sort((a, b) =>
    Number(b.extension.toLowerCase() === '.3mf') - Number(a.extension.toLowerCase() === '.3mf')));
}

export function primaryModel(groups: CatalogFile[][]) {
  if (groups.length === 1 && groups[0].length === 1) return groups[0][0];
}

function oklab(hex: string) {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b);
  const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b);
  const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
  return [.2104542553 * l + .793617785 * m - .0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + .4505937099 * s,
    .0259040371 * l + .7827717662 * m - .808675766 * s];
}

export function nearestSwatch(color: ModelColor, stock: PrintSettings['swatches']) {
  if (color.suggested) return;
  const [l, a, b] = oklab(color.hex);
  const chroma = Math.hypot(a, b);
  let best: PrintSettings['swatches'][number] | undefined;
  let distance = .135;
  for (const swatch of stock) {
    if (!swatch.available || (color.material && swatch.material.toLowerCase() !== color.material.toLowerCase())) continue;
    const [light, x, y] = oklab(swatch.hex);
    const saturation = Math.hypot(x, y);
    // Never let a dull brown or gray stand in for a vivid, saturated color.
    if (chroma > .045 && (saturation < chroma * .5 || a * x + b * y < chroma * saturation * .84)) continue;
    const delta = Math.hypot(l - light, a - x, b - y);
    if (delta < distance) { best = swatch; distance = delta; }
  }
  return best;
}
