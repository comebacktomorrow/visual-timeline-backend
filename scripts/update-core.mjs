// Rebuilds web/vt-core.js (the viewer's copy of the plugin's timeline core)
// from a release of the Visual Timeline plugin, and records which one in
// web/vt-core.source.
//
//   node scripts/update-core.mjs <plugin tag or commit SHA>   pin a new ref
//   node scripts/update-core.mjs                              rebuild the recorded ref
//
// It downloads that ref's source from GitHub (codeload), then bundles
// src/core.ts exactly as the plugin's `npm run build:web` does (run `npm ci`
// first). The core imports only its own files, so the plugin's dependencies
// aren't needed, except two that change the output: esbuild itself, and
// @grafana/tsconfig, which the plugin's tsconfig extends (it decides how class
// fields compile). Both are pinned in this repo's package.json to the
// versions in that ref's package-lock.json; the script refuses to build when
// they differ, so bump the pins to match. CI rebuilds the recorded ref and
// fails if web/vt-core.js differs.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_REPO = 'comebacktomorrow/visual-timeline';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourceFile = join(root, 'web/vt-core.source');
const outFile = join(root, 'web/vt-core.js');

const ref = process.argv[2] ?? readFileSync(sourceFile, 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#'))?.trim();
if (!ref || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(ref)) {
  console.error(`usage: node scripts/update-core.mjs <plugin tag or commit SHA>  (got ${JSON.stringify(ref)})`);
  process.exit(2);
}

const PINNED = ['esbuild', '@grafana/tsconfig'];
const esbuild = join(root, 'node_modules/.bin/esbuild');
// inside the repo (gitignored), not the system temp folder: the plugin's
// tsconfig extends @grafana/tsconfig, which resolves up to this node_modules
const work = mkdtempSync(join(root, '.core-build-'));
try {
  const url = `https://codeload.github.com/${PLUGIN_REPO}/tar.gz/${ref}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`${url}: HTTP ${res.status}`);
  }
  const tarball = join(work, 'src.tgz');
  writeFileSync(tarball, Buffer.from(await res.arrayBuffer()));
  const extracted = join(work, 'src');
  execFileSync('mkdir', [extracted]);
  execFileSync('tar', ['-xzf', tarball, '-C', extracted]);
  const [top] = readdirSync(extracted);
  const pluginLock = JSON.parse(readFileSync(join(extracted, top, 'package-lock.json'), 'utf8')).packages;
  const mismatched = PINNED.flatMap((name) => {
    const want = pluginLock[`node_modules/${name}`]?.version;
    const have = JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8')).version;
    return want === have ? [] : [`${name}: plugin ${want}, here ${have}`];
  });
  if (mismatched.length) {
    throw new Error(`pin these in package.json to the plugin's versions, then npm install:\n  ${mismatched.join('\n  ')}`);
  }
  // the plugin's build:web, run from the plugin's root
  execFileSync(
    esbuild,
    ['src/core.ts', '--bundle', '--format=iife', '--global-name=VTCore', `--outfile=${outFile}`, '--log-level=warning'],
    { cwd: join(extracted, top), stdio: 'inherit' }
  );
  writeFileSync(sourceFile, `${ref}\n`);
  console.log(`web/vt-core.js built from ${PLUGIN_REPO}@${ref}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
