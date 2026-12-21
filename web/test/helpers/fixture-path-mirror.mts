import { accessSync, chmodSync, constants, copyFileSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'

// Resolve usable entries in PATH order; validate pinned targets and ancestry before copying.
export function mirrorExecutablePath(dirs: string[], dest: string, validate: (sources: readonly string[]) => void, select: (sources: readonly string[]) => readonly string[] = sources => sources): void {
  const selected = new Map<string, string>()
  for (const dir of dirs) {
    let names: string[]
    try { names = readdirSync(dir).sort() }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; throw e }
    for (const name of names) {
      if (selected.has(name)) continue
      const source = path.join(dir, name)
      try {
        const resolved = realpathSync(source)
        const st = statSync(resolved)
        if (!st.isFile() || !(st.mode & 0o111)) continue
        accessSync(resolved, constants.X_OK)
        selected.set(name, resolved)
      } catch (e) {
        if (['ENOENT', 'ELOOP', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) continue
        throw e
      }
    }
  }
  if (!selected.size) throw new Error('no usable fixture executables')
  const candidates = [...selected.values()]
  const chosen = select(candidates)
  if (!chosen.length) throw new Error('no trusted fixture executables')
  if (chosen.some(source => !candidates.includes(source))) throw new Error('selector returned an unknown source')
  validate(chosen)
  const approved = new Set(chosen)
  mkdirSync(dest, { mode: 0o700 })
  for (const [name, source] of selected) {
    if (!approved.has(source)) continue
    const target = path.join(dest, name)
    copyFileSync(source, target, constants.COPYFILE_FICLONE)
    chmodSync(target, 0o755)
  }
}
