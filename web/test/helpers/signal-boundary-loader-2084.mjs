export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context)
  const target = new URL(resolved.url)
  const parent = context.parentURL ? new URL(context.parentURL) : null
  if ((process.env.DAZL_SIGNAL_BOUNDARY === 'outcome' || process.env.DAZL_SIGNAL_BOUNDARY === 'control') && target.pathname.endsWith('/lib/scan/targeting.ts')) {
    throw new Error('signal boundary: targeting dependency refused')
  }
  if (process.env.DAZL_SIGNAL_BOUNDARY === 'wordings' && parent?.pathname.endsWith('/lib/scan/signal-wordings.ts')) {
    throw new Error('signal boundary: wording dependency refused')
  }
  return resolved
}
