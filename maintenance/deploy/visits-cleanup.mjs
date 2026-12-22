/** Invoke the pinned installed Scripts entrypoint, preserving --dry-run/--apply semantics. */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scriptsRuntime } from './scripts-runtime.mjs';
const runtime = scriptsRuntime({ dir: process.env.TFC_SCRIPTS_DIR, version: process.env.TFC_SCRIPTS_VERSION });
if (!process.env.TFC_FIREBASE_PROJECT && !process.env.FIREBASE_PROJECT_ID)
  throw new Error('Укажите TFC_FIREBASE_PROJECT');
const result = spawnSync(
  process.execPath,
  [fileURLToPath(runtime.module('visits-cleanup.mjs')), ...process.argv.slice(2)],
  {
    stdio: 'inherit',
    env: { ...process.env, TFC_FIREBASE_PROJECT: process.env.TFC_FIREBASE_PROJECT || process.env.FIREBASE_PROJECT_ID },
  },
);
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
