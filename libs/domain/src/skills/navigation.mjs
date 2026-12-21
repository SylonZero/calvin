/**
 * Navigation & context skills: switch product, open asset, where am I,
 * who owns, dependencies, search, list products/assets.
 */

import { setActiveProduct, setActiveAsset } from '../context.mjs'

export function normalizeName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const STOP = new Set(['the', 'and', 'for', 'of', 'to', 'my', 'a', 'an', 'on', 'in', 'this', 'that'])

export function scoreMatch(query, target) {
  const q = normalizeName(query)
  const t = normalizeName(target)
  if (!q || !t) return 0
  if (q === t) return 100
  if (t.startsWith(q) || q.startsWith(t)) return 85
  if (t.includes(q) || q.includes(t)) return 70
  const qTokens = q.split(' ').filter((w) => w.length > 1 && !STOP.has(w))
  const tTokens = t.split(' ')
  if (!qTokens.length) return 0
  let overlap = 0
  for (const w of qTokens) {
    if (tTokens.some((x) => x === w || (w.length >= 3 && x.startsWith(w)))) overlap++
  }
  return Math.round((overlap / qTokens.length) * 60)
}

/** Rank candidates by fuzzy score. Exact matches win outright. */
export function findMatches(query, items, getName = (i) => i.name) {
  const scored = items
    .map((item) => ({ item, score: scoreMatch(query, getName(item)) }))
    .filter((x) => x.score >= 25)
    .sort((a, b) => b.score - a.score)
  if (!scored.length) return { matches: [], ambiguous: false }
  const top = scored[0]
  if (top.score === 100) return { matches: [top.item], ambiguous: false }
  const close = scored.filter((x) => top.score - x.score < 20)
  if (close.length === 1) return { matches: [top.item], ambiguous: false }
  return { matches: close.slice(0, 4).map((x) => x.item), ambiguous: true }
}

export async function getProducts(ctx, { callTool }, { refresh = false } = {}) {
  if (!refresh && ctx.productsCache && Date.now() - ctx.productsCache.at < 60_000) {
    return ctx.productsCache.products
  }
  const res = await callTool('list_products', {})
  const products = Array.isArray(res) ? res : res?.items || []
  ctx.productsCache = { at: Date.now(), products }
  return products
}

export async function listProducts(ctx, { callTool }) {
  const products = await getProducts(ctx, { callTool })
  if (!products.length) return { speech: 'I do not see any products for your key.' }
  ctx.lastList = { kind: 'products', items: products }
  const lines = products.map(
    (p, i) => `${i + 1}. ${p.name} — ${p.assetCount ?? '?'} assets, ${p.activePlanCount ?? '?'} active plans, ${p.specCount ?? 0} specs`,
  )
  return {
    speech: `You can see ${products.length} products: ${products.map((p) => p.name).join(', ')}. Say "switch to ${products[0].name}" to make one active.`,
    detail: lines.join('\n'),
  }
}

export async function switchProduct(ctx, { callTool }, { query }) {
  const products = await getProducts(ctx, { callTool })
  if (!products.length) return { speech: 'I do not see any products for your key.' }
  const { matches, ambiguous } = findMatches(query, products, (p) => `${p.name} ${p.slug}`)
  if (!matches.length) {
    ctx.lastList = { kind: 'products', items: products }
    return {
      speech: `I couldn't find a product matching "${query}". You can see ${products.map((p) => p.name).join(', ')}.`,
      detail: products.map((p) => `${p.name} (${p.slug})`).join('\n'),
    }
  }
  if (ambiguous) {
    ctx.lastList = { kind: 'products', items: matches }
    return {
      speech: `I found ${matches.length} products matching "${query}": ${matches.map((p, i) => `${i + 1}, ${p.name}`).join('; ')}. Which one? Say "the first one" or repeat the name.`,
    }
  }
  const product = matches[0]
  setActiveProduct(ctx, product)
  return {
    speech: `Switched to ${product.name}. ${product.description || ''} It has ${product.assetCount ?? '?'} assets and ${product.activePlanCount ?? '?'} active plans. What would you like to look at?`,
    detail: `${product.name} (${product.slug})\n${product.description || ''}\nAssets: ${product.assetCount ?? '?'} · Active plans: ${product.activePlanCount ?? '?'} · Specs: ${product.specCount ?? 0} · Work items: ${product.workItemCount ?? 0}`,
    state: { activeProduct: product },
  }
}

/**
 * Make the product of the item on screen the active product (best effort).
 * Product is the only level: when a review item or a spec/plan from another
 * product is opened, the active product follows it.
 */
export async function focusProduct(ctx, { callTool }, nameOrId) {
  const wanted = String(nameOrId || '').toLowerCase().trim()
  if (!wanted) return null
  const same = (p) => p && [p.name, p.slug, p.id].some((v) => String(v || '').toLowerCase() === wanted)
  if (same(ctx.activeProduct)) return ctx.activeProduct
  let products = []
  try {
    // Prefer the untraced lookup when the orchestrator provides one, so the
    // product switch never shows up as a model tool call.
    const caller = typeof ctx.lookupCallTool === 'function' ? { callTool: ctx.lookupCallTool } : { callTool }
    products = await getProducts(ctx, caller)
  } catch {
    return null
  }
  const match = products.find(same) || products.find((p) => String(p.name || '').toLowerCase() === wanted || String(p.slug || '').toLowerCase() === wanted)
  if (match) {
    setActiveProduct(ctx, match)
    return match
  }
  return null
}

async function getProductDetail(ctx, { callTool }, product) {
  const detail = await callTool('get_product', { slug: product.slug })
  const assets = Array.isArray(detail?.assets) ? detail.assets : []
  ctx.assetsCache = { productId: product.id || detail?.id || null, assets: assets.map((a) => ({ name: a.name })).filter((a) => a.name) }
  return detail
}

export async function listAssets(ctx, { callTool }) {
  if (!ctx.activeProduct) return { speech: 'No product is active. Say "switch to" and a product name first.' }
  const detail = await getProductDetail(ctx, { callTool }, ctx.activeProduct)
  const assets = detail.assets || []
  ctx.lastList = { kind: 'assets', items: assets }
  if (!assets.length) return { speech: `${detail.name} has no assets yet.` }
  return {
    speech: `${detail.name} has ${assets.length} assets: ${assets.map((a) => a.name).join(', ')}. Say "open" and an asset name.`,
    detail: assets.map((a) => `• ${a.name} (${a.type}${a.layer ? ', ' + a.layer : ''}) — ${a.health || 'unknown'}${a.owners?.length ? ', owner ' + a.owners.map((o) => o.name).join(', ') : ''}`).join('\n'),
  }
}

export function describeAsset(asset, productName) {
  const owners = asset.owners?.length ? asset.owners.map((o) => o.name).join(', ') : 'no listed owner'
  const debt = asset.techDebtScore ?? asset.derivedTechDebtScore
  return `${asset.name} is a ${asset.type}${asset.layer ? ' (' + asset.layer + ')' : ''} in ${productName || 'the product'}. Owner: ${owners}. Health: ${asset.health || 'unknown'}${debt != null ? `, tech debt score ${debt}` : ''}${asset.openDebtCount ? `, ${asset.openDebtCount} open debt item${asset.openDebtCount === 1 ? '' : 's'}` : ''}.`
}

export async function switchAsset(ctx, { callTool }, { query }) {
  if (!ctx.activeProduct) {
    // No product active: search across visible products.
    const res = await callTool('search', { query, types: ['asset'], limit: 5 })
    const results = res?.results || []
    if (!results.length) return { speech: `I couldn't find an asset matching "${query}". Switch to a product first, or say "list products".` }
    if (results.length === 1) {
      const product = (await getProducts(ctx, { callTool })).find((p) => p.id === results[0].productId)
      if (product) setActiveProduct(ctx, product)
      return switchAsset(ctx, { callTool }, { query: results[0].title })
    }
    ctx.lastList = { kind: 'search', items: results.map((r) => ({ title: r.title, subtitle: r.productName, productId: r.productId, assetId: r.id })) }
    return {
      speech: `I found ${results.length} assets matching "${query}": ${results.map((r, i) => `${i + 1}, ${r.title} in ${r.productName}`).join('; ')}. Which product should I switch to first?`,
      detail: results.map((r, i) => `${i + 1}. ${r.title} — ${r.productName}`).join('\n'),
    }
  }
  const productDetail = await getProductDetail(ctx, { callTool }, ctx.activeProduct)
  const assets = productDetail.assets || []
  const { matches, ambiguous } = findMatches(query, assets)
  if (!matches.length) {
    ctx.lastList = { kind: 'assets', items: assets }
    return {
      speech: `I couldn't find an asset matching "${query}" in ${productDetail.name}. Its assets are: ${assets.map((a) => a.name).join(', ')}.`,
    }
  }
  if (ambiguous) {
    ctx.lastList = { kind: 'assets', items: matches }
    return {
      speech: `I found ${matches.length} assets matching "${query}": ${matches.map((a, i) => `${i + 1}, ${a.name}`).join('; ')}. Which one?`,
    }
  }
  const asset = matches[0]
  setActiveAsset(ctx, asset)
  return {
    speech: `Opened ${asset.name}. ${describeAsset(asset, productDetail.name)}`,
    detail: `${describeAsset(asset, productDetail.name)}\n${asset.description || ''}\nRepo: ${asset.repositoryUrl || '—'}${asset.repoPath ? ' · ' + asset.repoPath : ''}`,
    state: { activeAsset: asset },
  }
}

export function whereAmI(ctx) {
  const parts = []
  if (ctx.user?.name) parts.push(`You are ${ctx.user.name}`)
  const lens = ctx.lens || ctx.defaultLens
  if (lens) parts.push(`in the ${lens.replace('_', ' ')} lens`)
  if (ctx.activeProduct) parts.push(`working in ${ctx.activeProduct.name}`)
  else parts.push('with no product selected')
  if (ctx.activeAsset) parts.push(`focused on the asset ${ctx.activeAsset.name}`)
  const speech = parts.join(', ') + '.'
  return {
    speech: speech.charAt(0).toUpperCase() + speech.slice(1),
    detail: [
      `User: ${ctx.user?.name || '—'}${ctx.user?.email ? ' <' + ctx.user.email + '>' : ''}`,
      `Lens: ${lens || '—'}${ctx.lenses?.length ? ' (available: ' + ctx.lenses.join(', ') + ')' : ''}`,
      `Product: ${ctx.activeProduct ? ctx.activeProduct.name : '—'}`,
      `Asset: ${ctx.activeAsset ? ctx.activeAsset.name : '—'}`,
    ].join('\n'),
  }
}

async function resolveAsset(ctx, { callTool }, query) {
  if (!query) return { asset: ctx.activeAsset, productName: ctx.activeProduct?.name }
  if (ctx.activeProduct) {
    const detail = await getProductDetail(ctx, { callTool }, ctx.activeProduct)
    const { matches, ambiguous } = findMatches(query, detail.assets || [])
    if (matches.length === 1 && !ambiguous) return { asset: matches[0], productName: detail.name }
    if (ambiguous) return { ambiguous: matches, productName: detail.name }
  }
  const res = await callTool('search', { query, types: ['asset'], limit: 5 })
  const results = res?.results || []
  if (results.length === 1) {
    const asset = await callTool('get_asset', { id: results[0].id })
    return { asset, productName: asset.productName }
  }
  if (results.length > 1) return { ambiguous: results.map((r) => ({ id: r.id, name: r.title })), productName: null }
  return { asset: null, productName: null }
}

export async function whoOwns(ctx, { callTool }, { query }) {
  const { asset, ambiguous, productName } = await resolveAsset(ctx, { callTool }, query)
  if (ambiguous) {
    return { speech: `Which asset do you mean? ${ambiguous.map((a, i) => `${i + 1}, ${a.name || a.title}`).join('; ')}.` }
  }
  if (!asset) return { speech: 'No asset is open. Say "open" and an asset name first.' }
  const full = await callTool('get_asset', { id: asset.id })
  const owners = full.owners?.length ? full.owners.map((o) => o.name).join(', ') : 'no listed owner'
  let speech = `${full.name} is owned by ${owners}.`
  const detailLines = [`Owners of ${full.name}: ${owners}`]
  if (full.productId) {
    const people = await callTool('list_product_people', { productId: full.productId })
    const roles = []
    for (const m of people?.members || []) {
      const area = m.area ? ` (${m.area})` : ''
      roles.push(`${m.name} is ${m.responsibility.replace('_', ' ')}${area}`)
    }
    for (const co of people?.codeOwners || []) {
      roles.push(`${co.name} is code owner of ${co.assets.map((a) => a.name).join(', ')}`)
    }
    if (roles.length) {
      speech += ` On ${full.productName || productName || 'this product'}: ${roles.slice(0, 4).join('; ')}.`
      detailLines.push(...roles)
    }
  }
  return { speech, detail: detailLines.join('\n') }
}

export async function dependencies(ctx, { callTool }, { query }) {
  const { asset, ambiguous } = await resolveAsset(ctx, { callTool }, query)
  if (ambiguous) {
    return { speech: `Which asset do you mean? ${ambiguous.map((a, i) => `${i + 1}, ${a.name || a.title}`).join('; ')}.` }
  }
  if (!asset) return { speech: 'No asset is open. Say "open" and an asset name first.' }
  const full = await callTool('get_asset', { id: asset.id })
  const edges = full.dependencyEdges || []
  const upstream = edges.filter((e) => e.direction === 'upstream')
  const downstream = edges.filter((e) => e.direction === 'downstream')
  const parts = []
  if (upstream.length) parts.push(`${full.name} depends on ${upstream.map((e) => e.assetName).join(', ')}`)
  if (downstream.length) parts.push(`It is depended on by ${downstream.map((e) => e.assetName).join(', ')}`)
  const speech = parts.length ? parts.join('. ') + '.' : `${full.name} has no mapped dependency edges.`
  return {
    speech,
    detail: [
      `Upstream (${upstream.length}): ${upstream.map((e) => `${e.assetName}${e.description ? ' — ' + e.description : ''}`).join('; ') || '—'}`,
      `Downstream (${downstream.length}): ${downstream.map((e) => `${e.assetName}${e.description ? ' — ' + e.description : ''}`).join('; ') || '—'}`,
    ].join('\n'),
  }
}

export async function searchAll(ctx, { callTool }, { query }) {
  const res = await callTool('search', { query, productId: ctx.activeProduct?.id, limit: 5 })
  const results = res?.results || []
  if (!results.length) return { speech: `Nothing found for "${query}".` }
  ctx.lastList = {
    kind: 'search',
    items: results.map((r) => ({ title: r.title, subtitle: `${r.type} · ${r.productName || ''}`, subjectType: r.type === 'spec' ? 'spec' : r.type === 'plan' ? 'code_plan' : null, subjectId: r.id, productId: r.productId })),
  }
  return {
    speech: `Found ${results.length} results for "${query}": ${results.slice(0, 4).map((r, i) => `${i + 1}, ${r.title} (${r.type})`).join('; ')}.`,
    detail: results.map((r, i) => `${i + 1}. [${r.type}] ${r.title}${r.productName ? ' — ' + r.productName : ''}${r.status ? ' (' + r.status + ')' : ''}`).join('\n'),
  }
}
