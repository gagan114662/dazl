// Renders the real Home results panel (app/app/home-results.tsx) without a browser, requests or a running app: the component's
// own code and the real modules it imports. Its three reads (/api/home/results, /api/home/ready, /api/scan/jobs) are given as
// the state each read sets, in the component's useState order. Effects never run, so nothing is fetched.
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'

const require = createRequire(import.meta.url)
const web = new URL('../../', import.meta.url)

function moduleFile(base: URL, specifier: string): string {
  for (const suffix of ['', '.ts', '.tsx']) {
    const path = fileURLToPath(new URL(specifier + suffix, base))
    if (existsSync(path) && /\.tsx?$/.test(path)) return path
  }
  throw new Error(`home-panel: cannot find ${specifier}`)
}

// hooks: the panel's own useState/useEffect stand-ins. A child component (the retry button) keeps React's real hooks.
function component(file: string, hooks?: { useState: () => unknown[]; useEffect: () => void }): { default: ComponentType } {
  const { outputText } = ts.transpileModule(readFileSync(file, 'utf8'), {
    fileName: file, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  })
  const exports = {} as { default: ComponentType }
  const load = (id: string): unknown => {
    if (id === 'react' && hooks) return { ...require('react'), ...hooks }
    if (id === 'next/link') return { default: 'a' }
    if (id.endsWith('.css')) return {}
    if (id.startsWith('@/')) return require(moduleFile(web, id.slice(2)))
    if (id.startsWith('.')) {
      const path = moduleFile(pathToFileURL(file), id)
      return path.endsWith('.tsx') ? component(path) : require(path)
    }
    return require(id)
  }
  vm.runInNewContext(outputText, { exports, require: load })
  return exports
}

export function renderHomePanel(results: unknown, ready: unknown, jobs: unknown): string {
  const state = [results, ready, jobs]
  const panel = component(fileURLToPath(new URL('app/app/home-results.tsx', web)), { useState: () => [state.shift()], useEffect: () => {} })
  return renderToStaticMarkup(createElement(panel.default))
}
