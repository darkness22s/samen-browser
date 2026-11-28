// Bundles the Electron main process, preload and renderer, then copies the static renderer assets.
import * as esbuild from 'esbuild';
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(root, 'src');
const dist = path.join(root, 'dist');
const rendererOut = path.join(dist, 'renderer');

rmSync(dist, { recursive: true, force: true });
mkdirSync(rendererOut, { recursive: true });

const shared = { bundle: true, logLevel: 'warning', target: 'es2022', legalComments: 'none' };

await Promise.all([
  esbuild.build({
    ...shared,
    entryPoints: [path.join(src, 'main.ts')],
    outfile: path.join(dist, 'main.cjs'),
    platform: 'node',
    format: 'cjs',
    // @samen/core stays external and is loaded with import(): its daemon spawn resolves
    // daemon-cli.js from import.meta.url, which only works while it is a real file in packages/core.
    external: ['electron', '@samen/core'],
  }),
  esbuild.build({
    ...shared,
    entryPoints: [path.join(src, 'preload.ts')],
    outfile: path.join(dist, 'preload.cjs'),
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
  }),
  esbuild.build({
    ...shared,
    entryPoints: [path.join(src, 'renderer', 'index.ts')],
    outfile: path.join(rendererOut, 'app.js'),
    platform: 'browser',
    format: 'iife',
  }),
]);

cpSync(path.join(src, 'renderer', 'index.html'), path.join(rendererOut, 'index.html'));
cpSync(path.join(src, 'renderer', 'styles.css'), path.join(rendererOut, 'styles.css'));
cpSync(path.join(src, 'renderer', 'fonts'), path.join(rendererOut, 'fonts'), { recursive: true });

console.log('desktop build ok');
