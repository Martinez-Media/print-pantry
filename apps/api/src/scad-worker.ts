import { readFileSync } from 'node:fs';
import { buffer } from 'node:stream/consumers';
import { deserialize } from 'node:v8';
import { createOpenSCAD } from 'openscad-wasm-prebuilt';

type Job = { entry: string; files: { path: string; bytes: Buffer }[]; defines: string[]; maxStl: number };
type MemFS = {
  mkdirTree(path: string): void;
  write(stream: { path: string; position: number }, data: Uint8Array, offset: number, length: number, position?: number): number;
};

async function render() {
  const { entry, files, defines, maxStl }: Job = deserialize(await buffer(process.stdin));
  // This build embeds the WASM and has no socket imports or host filesystem mounts.
  Reflect.deleteProperty(globalThis, 'fetch');
  Reflect.deleteProperty(globalThis, 'WebSocket');
  let failure: string | undefined;
  function diagnostic(line: string) {
    // Some imports and assertions produce a partial STL and exit 0 even with --hardwarnings.
    if (/^ECHO:/.test(line)) return;
    if (/can't open|couldn't be opened|could not read file/i.test(line)) {
      failure ??= 'OpenSCAD could not open a required project dependency.';
    } else if (/warning|error:|deprecated:|unsupported|not a 3D object|empty|^\s*Status:(?!\s*NoError$)/i.test(line)) {
      failure ??= 'OpenSCAD reported a warning, invalid design or unsupported input. Check the design and its parameters.';
    }
  }
  const model = (await createOpenSCAD({ print: diagnostic, printErr: diagnostic })).getInstance();
  const fs = model.FS as typeof model.FS & MemFS;
  fs.mkdir('/fonts');
  fs.writeFile('/fonts/fonts.conf', '<fontconfig><dir>/fonts</dir><cachedir>/tmp</cachedir></fontconfig>');
  fs.writeFile('/fonts/Roboto.ttf', readFileSync(process.argv[2]));
  for (const { path, bytes } of files) {
    const file = `/project/${path}`;
    fs.mkdirTree(file.slice(0, file.lastIndexOf('/')));
    fs.writeFile(file, bytes);
  }

  // MEMFS storage and diagnostic buffers are outside the WASM linear memory limit.
  const write = fs.write;
  let remaining = maxStl + 1024 * 1024;
  fs.write = (...args: Parameters<MemFS['write']>) => {
    const [stream, , , length, position] = args;
    remaining -= length;
    if (remaining < 0 || (position ?? stream.position) + length > maxStl) {
      throw new Error('OpenSCAD exceeded its output limit (250,000 facets).');
    }
    return write(...args);
  };
  const status = model.callMain(['--backend=Manifold', '--hardwarnings', '--export-format', 'binstl',
    '-o', '/result.stl', ...defines, `/project/${entry}`]);
  if (failure || status) throw new Error(failure ?? 'OpenSCAD could not generate a 3D object.');
  process.stdout.write(fs.readFile('/result.stl', { encoding: 'binary' }));
}

render().catch(error => {
  process.exitCode = 2;
  process.stderr.write(error instanceof Error && error.message.startsWith('OpenSCAD ')
    ? error.message : 'OpenSCAD failed to render the design within resource limits.');
});
