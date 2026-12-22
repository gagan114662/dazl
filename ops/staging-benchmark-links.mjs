import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const inside = (root, path) => path.startsWith(root + sep)
const allowed = (web, path) => ['.next', 'node_modules'].some(dir => path === resolve(web, dir) || inside(resolve(web, dir), path))

function entry(web, path, target) {
  const link = resolve(web, path)
  if (!inside(resolve(web, '.next'), link) || path !== relative(web, link) || !target || isAbsolute(target) ||
      !allowed(web, resolve(dirname(link), target))) throw new Error('runtime link leaves the staging build or dependencies')
  return { link, target }
}

function verify(web, { link, target }) {
  if (!allowed(web, realpathSync(link))) throw new Error('runtime link resolves outside the staging build or dependencies')
  return [relative(web, link), target]
}

export function stageLinks(mode, cwd) {
  const web = realpathSync(cwd), build = resolve(web, '.next'), manifest = resolve(build, 'staging-runtime-links.json')
  if (!lstatSync(build).isDirectory()) throw new Error('the staging build must be a directory')
  if (mode === 'pack') {
    const links = []
    const walk = dir => {
      for (const file of readdirSync(dir, { withFileTypes: true })) {
        if (/^\.env|\.(key|pem)$/.test(file.name)) throw new Error('unexpected key-shaped file in the staging build')
        const path = resolve(dir, file.name)
        if (file.isSymbolicLink()) {
          const target = readlinkSync(path)
          links.push(entry(web, relative(web, path), isAbsolute(target) ? relative(dirname(path), target) : target))
        } else if (file.isDirectory()) walk(path)
        else if (!file.isFile()) throw new Error('unexpected staging build member type')
      }
    }
    walk(build)
    // Record portable links without putting link entries or Linux native dependencies in the archive.
    writeFileSync(manifest, JSON.stringify(links.map(link => verify(web, link))), { flag: 'wx' })
    for (const { link } of links) unlinkSync(link)
  } else if (mode === 'restore') {
    if (!lstatSync(manifest).isFile()) throw new Error('missing regular runtime link manifest')
    const links = JSON.parse(readFileSync(manifest, 'utf8')).map(([path, target]) => entry(web, path, target))
    for (const { link, target } of links) {
      const parent = realpathSync(dirname(link))
      if (!inside(build, parent) && parent !== build)
        throw new Error('runtime link parent is outside the staging build')
      symlinkSync(target, link)
    }
    for (const link of links) verify(web, link)
  } else throw new Error('expected pack or restore')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { stageLinks(process.argv[2], process.argv[3]) }
  catch (error) {
    console.error(`staging benchmark links: ${error.message}`)
    process.exitCode = 1
  }
}
