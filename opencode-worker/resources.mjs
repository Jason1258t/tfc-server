import fs from 'node:fs';

export function classifyResources(s, c, previous = 'normal') {
  if (s.availableMiB < c.criticalAvailableMiB) return 'critical';
  if (s.minecraft) return 'stand';
  if (
    s.availableMiB < (previous === 'normal' ? c.minAvailableMiB : c.resumeAvailableMiB) ||
    s.memoryPsi >= c.memoryPsiMax ||
    s.swapFreeMiB < c.swapFreeMinMiB
  )
    return 'pressure';
  return 'normal';
}
export function readResources(config, proc = '/proc') {
  const mem = Object.fromEntries(
    [...fs.readFileSync(`${proc}/meminfo`, 'utf8').matchAll(/^(\w+):\s+(\d+)/gm)].map((m) => [
      m[1],
      Number(m[2]) / 1024,
    ]),
  );
  const pressure = fs.readFileSync(`${proc}/pressure/memory`, 'utf8').match(/some avg10=([\d.]+)/);
  const pattern = new RegExp(config.minecraftPattern, 'i');
  const minecraftPids = [];
  for (const entry of fs.readdirSync(proc, { withFileTypes: true })) {
    if (!/^\d+$/.test(entry.name)) continue;
    try {
      const cg = fs.readFileSync(`${proc}/${entry.name}/cgroup`, 'utf8');
      if (cg.includes('/ocw-') || cg.includes('ocw.slice')) continue;
      const executable = fs.readlinkSync(`${proc}/${entry.name}/exe`);
      if (!/\/java(?: \(deleted\))?$/.test(executable)) continue;
      const args = fs.readFileSync(`${proc}/${entry.name}/cmdline`, 'utf8').replaceAll('\0', ' ');
      if (pattern.test(args)) minecraftPids.push(Number(entry.name));
    } catch (e) {
      if (!['ENOENT', 'ESRCH'].includes(e.code)) {
        // Неизвестный Java-процесс другого пользователя: безопаснее задержать запуск.
        try {
          if (fs.readFileSync(`${proc}/${entry.name}/comm`, 'utf8').trim() === 'java')
            minecraftPids.push(Number(entry.name));
        } catch {
          /* Процесс уже завершился. */
        }
      }
    }
  }
  if (!Number.isFinite(mem.MemAvailable) || !pressure) throw new Error('Не удалось прочитать состояние памяти');
  return {
    availableMiB: Math.round(mem.MemAvailable),
    swapFreeMiB: Math.round(mem.SwapFree ?? 0),
    swapUsedMiB: Math.round((mem.SwapTotal ?? 0) - (mem.SwapFree ?? 0)),
    memoryPsi: Number(pressure[1]),
    minecraft: minecraftPids.length > 0,
    minecraftPids,
    checkedAt: Date.now(),
  };
}
