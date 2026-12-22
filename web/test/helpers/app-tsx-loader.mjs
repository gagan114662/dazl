// For tests that render one of the app's own client components (react-dom/server): the repo's .tsx loader
// (tsx-loader.mjs) plus the app's @/ import paths, resolved to the real files. Nothing is stubbed.
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
export { load } from './tsx-loader.mjs'
const web = new URL('../../', import.meta.url)
export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('@/')) {
    for (const suffix of ['.ts', '.tsx', '/index.ts']) {
      const url = new URL(specifier.slice(2) + suffix, web)
      if (existsSync(fileURLToPath(url))) return { url: url.href, shortCircuit: true }
    }
  }
  try {
    return await nextResolve(specifier, context)
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || !specifier.startsWith('.') || !context.parentURL) throw error
    for (const suffix of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
      const url = new URL(specifier + suffix, context.parentURL)
      if (existsSync(fileURLToPath(url))) return { url: url.href, shortCircuit: true }
    }
    throw error
  }
}
