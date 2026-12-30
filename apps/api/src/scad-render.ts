import { execFile } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import { serialize } from 'node:v8';
import { validateRelativePath } from './files.js';
import { RequestError } from './print-core.js';

export const rendererVersion = 'openscad-wasm-prebuilt@1.2.0-manifold-roboto-v1';
const maxStl = 84 + 50 * 250_000;
const worker = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './scad-worker.ts' : './scad-worker.js', import.meta.url));

export async function renderScad(entry: string, files: { path: string; bytes: Buffer }[], defines: string[]): Promise<Buffer> {
  const paths = new Set<string>();
  for (const { path, bytes } of files) {
    const parts = validateRelativePath(path);
    if (paths.has(path) || parts.includes('__proto__') || !/\.(scad|stl|svg|dxf|dat)$/i.test(path) ||
        (/\.scad$/i.test(path) && (!isUtf8(bytes) || bytes.includes(0)))) {
      throw new RequestError(422, 'Invalid or unsupported OpenSCAD input file.');
    }
    paths.add(path);
  }
  if (!paths.has(entry) || !/\.scad$/i.test(entry) || defines.length % 2 ||
      defines.some((arg, i) => i % 2 ? !/^[a-zA-Z_]\w*=/.test(arg) || arg.includes('\0') : arg !== '-D')) {
    throw new RequestError(422, 'Invalid OpenSCAD entry or parameters.');
  }

  // Only bootstrap assets are visible to Node. The embedded renderer has MEMFS only.
  const bundle = fileURLToPath(new URL('../', import.meta.resolve('openscad-wasm-prebuilt')));
  const font = fileURLToPath(import.meta.resolve('@expo-google-fonts/roboto/400Regular/Roboto_400Regular.ttf'));
  const input = serialize({ entry, files, defines, maxStl });
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [
      '--permission', `--allow-fs-read=${bundle}`, `--allow-fs-read=${font}`,
      '--disallow-code-generation-from-strings', '--max-old-space-size=128', '--wasm-max-mem-pages=4096',
      worker, font,
    ], { env: {}, encoding: 'buffer', timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: maxStl },
    (error, bytes, stderr) => {
      if (error) {
        const message = error.killed ? 'OpenSCAD rendering timed out.'
          : error.code === 2 ? stderr.toString().slice(0, 200)
          : 'OpenSCAD renderer failed or exceeded its resource limits.';
        return reject(new RequestError(422, message));
      }
      if (bytes.length <= 84 || bytes.length > maxStl || bytes.length !== 84 + 50 * bytes.readUInt32LE(80)) {
        return reject(new RequestError(422, 'OpenSCAD returned an empty or malformed binary STL.'));
      }
      resolve(bytes);
    });
    // Early exit (including a memory limit) can close stdin before the request finishes.
    child.stdin!.on('error', () => child.kill('SIGKILL')).end(input);
  });
}
