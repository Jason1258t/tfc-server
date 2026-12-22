/** Explicit immutable Scripts installation. Never resolve a sibling site checkout implicitly. */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export function scriptsRuntime({ dir, version }) {
  if (!dir || !path.isAbsolute(dir) || !version)
    throw new Error('Укажите абсолютный TFC_SCRIPTS_DIR и TFC_SCRIPTS_VERSION');
  const root = fs.realpathSync(dir);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (manifest.name !== '@tfc/scripts' || manifest.version !== version) {
    throw new Error(`TFC_SCRIPTS_DIR: ожидался @tfc/scripts@${version}`);
  }
  for (const name of ['pack.mjs', 'publish-data.mjs', 'firestore-rest.mjs']) {
    if (!fs.statSync(path.join(root, name)).isFile()) throw new Error(`Отсутствует Scripts entrypoint ${name}`);
  }
  const require = createRequire(path.join(root, 'package.json'));
  return {
    root,
    version,
    module(name) {
      return pathToFileURL(path.join(root, name)).href;
    },
    core(name) {
      return pathToFileURL(require.resolve(`@tfc/core/${name}`)).href;
    },
  };
}
