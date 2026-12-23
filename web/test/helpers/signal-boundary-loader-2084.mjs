export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context)
  const target = new URL(resolved.url)
  const parent = context.parentURL ? new URL(context.parentURL) : null
  if ((process.env.DAZL_SIGNAL_BOUNDARY === 'outcome' || process.env.DAZL_SIGNAL_BOUNDARY === 'control') && target.pathname.endsWith('/lib/scan/targeting.ts')) {
    throw new Error('signal boundary: targeting dependency refused')
  }
  if (['wordings', 'wordings-control'].includes(process.env.DAZL_SIGNAL_BOUNDARY) && parent?.pathname.endsWith('/lib/scan/signal-wordings.ts')) {
    throw new Error('signal boundary: wording dependency refused')
  }
  return resolved
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context)
  if (process.env.DAZL_SIGNAL_BOUNDARY === 'wordings-control' && new URL(url).pathname.endsWith('/lib/scan/signal-wordings.ts')) {
    return { ...result, source: `import 'node:assert/strict'\n${String(result.source)}` }
  }
  return result
}
