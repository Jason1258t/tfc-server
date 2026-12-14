#!/usr/bin/env node
/**
 * Ключи OCW сервера прямо на сервере, без HTTP — для первого ключа администратора.
 * Ключи OCW отдельные от pack-ключей.
 *
 *   DATA_DIR=<папка> node cli.mjs key add <имя> [--role admin|worker|site]
 *   DATA_DIR=<папка> node cli.mjs key list
 *   DATA_DIR=<папка> node cli.mjs key revoke <id>
 *
 * Работающий сервер подхватывает изменения ключей сам (перечитывает keys.json).
 */
import { openAuth } from './lib/auth.mjs';

const [cmd, sub, ...rest] = process.argv.slice(2);
const dataDir = process.env.DATA_DIR ?? './data';
const auth = openAuth(dataDir);
const flag = (name, def) => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest.splice(i, 2)[1] : def;
};

try {
  if (cmd === 'key' && sub === 'add') {
    const role = flag('--role', 'site');
    const k = await auth.add(rest.join(' '), role, 'cli');
    console.log(
      `Ключ OCW «${k.name}» (${k.role}), id ${k.id}. Сохраните его — больше он нигде не показывается:\n${k.key}`,
    );
  } else if (cmd === 'key' && sub === 'list') {
    for (const k of await auth.list())
      console.log(`${k.id}  ${k.role.padEnd(6)}  ${k.name}  (${k.createdAt}, выдал ${k.createdBy})`);
  } else if (cmd === 'key' && sub === 'revoke') {
    const k = await auth.revoke(rest[0]);
    console.log(`Отозван ключ OCW «${k.name}» (${k.role})`);
  } else {
    console.log('DATA_DIR=<папка> node cli.mjs key add <имя> [--role admin|worker|site] | key list | key revoke <id>');
    process.exit(cmd ? 1 : 0);
  }
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
