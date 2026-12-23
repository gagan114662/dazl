import { parse, type DefaultTreeAdapterMap } from 'parse5'

type Element = DefaultTreeAdapterMap['element']
type Parent = DefaultTreeAdapterMap['parentNode']
export type AboutOffice = { heading: string; address: string }

const element = (node: DefaultTreeAdapterMap['node']): node is Element => 'tagName' in node
const headingLevel = (node: Element) => /^h[1-6]$/.test(node.tagName) ? Number(node.tagName[1]) : 0
const officeSection = /^(?:our )?(?:offices|office locations|locations)\s*:?$/i
const otherBusiness = /\b(?:customers?|clients?|partners?|testimonials?|stockists?|resellers?|service areas?)\b/i
const inline = /^(?:span|strong|b|em|i|small|abbr|br)$/

function hidden(node: Element): boolean {
  return node.attrs.some(({ name, value }) => name === 'hidden' || name === 'inert' ||
    (name === 'aria-hidden' && value.trim().toLowerCase() === 'true') ||
    (name === 'style' && /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(value)) ||
    (name === 'class' && /(?:^|\s)(?:hidden|invisible|sr-only|visually-hidden|d-none)(?:\s|$)/i.test(value)))
}

function inlineText(node: Element): string {
  const pending = [...node.childNodes].reverse()
  const parts: string[] = []
  let length = 0
  let visited = 0
  if (hidden(node)) return ''
  while (pending.length) {
    if (++visited > 64 || pending.length > 64) return ''
    const child = pending.pop()!
    if ('value' in child) {
      length += child.value.length
      if (length > 300) return ''
      parts.push(child.value)
    } else if (element(child)) {
      if (!inline.test(child.tagName) || hidden(child)) return ''
      for (let i = child.childNodes.length - 1; i >= 0; i--) pending.push(child.childNodes[i])
    }
  }
  return parts.join(' ').trim().replace(/\s+/g, ' ')
}

function visibleText(node: Element): string {
  if (hidden(node)) return ''
  const pending = [...node.childNodes].reverse()
  const parts: string[] = []
  let length = 0
  let visited = 0
  while (pending.length) {
    if (++visited > 128 || pending.length > 128) return ''
    const child = pending.pop()!
    if ('value' in child) {
      length += child.value.length
      if (length > 400) return ''
      parts.push(child.value)
    } else if (element(child) && !hidden(child) && !/^(?:script|style|template)$/.test(child.tagName)) {
      for (let i = child.childNodes.length - 1; i >= 0; i--) pending.push(child.childNodes[i])
    }
  }
  return parts.join(' ').trim().replace(/\s+/g, ' ')
}

function childrenWithoutProse(node: Parent): Element[] {
  if (node.childNodes.some(child => 'value' in child && child.value.trim())) return []
  return node.childNodes.filter(element)
}

function sectionHeading(node: Element): Element {
  if (node.tagName === 'header') {
    return node.childNodes.find((child): child is Element => element(child) && !!headingLevel(child) && !hidden(child)) ?? node
  }
  if (node.tagName === 'div') {
    const [first, ...subtitle] = childrenWithoutProse(node)
    if (first && headingLevel(first) && !hidden(first) &&
        (!subtitle.length || (otherBusiness.test(inlineText(first)) && subtitle.every(n => n.tagName === 'p' || inline.test(n.tagName))))) return first
  }
  return node
}

function listOffices(list: Element): AboutOffice[] {
  if (hidden(list)) return []
  return childrenWithoutProse(list).flatMap(item => {
    if (item.tagName !== 'li' || hidden(item)) return []
    const [label, block, ...extra] = childrenWithoutProse(item)
    if (!label || !block || extra.length || !/^(?:span|p|h[1-6])$/.test(label.tagName) || hidden(block)) return []
    const [address, ...siblings] = block.tagName === 'a' ? childrenWithoutProse(block) : [block]
    if (!address || siblings.length || address.tagName !== 'address') return []
    return [{ heading: inlineText(label), address: inlineText(address) }]
  })
}

// A place label alone says nothing about who uses that address. An About directory must
// have its own office title, and the label and address must stay in the same list item or sibling pair.
export function aboutOfficeEntries(markup: string): AboutOffice[] {
  const offices: AboutOffice[] = []
  const pending: Parent[] = [parse(markup)]
  let visited = 0
  while (pending.length) {
    if (++visited > 12_000 || pending.length > 12_000) return []
    const parent = pending.pop()!
    const nodes = parent.childNodes.filter(node => element(node) || ('value' in node && node.value.trim()))
    const foreignLevels: number[] = []
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]
      if (!element(node) || hidden(node) || /^(?:head|nav|aside|footer)$/.test(node.tagName)) continue
      const marker = sectionHeading(node)
      const level = headingLevel(marker)
      if (level) while ((foreignLevels.at(-1) ?? 0) >= level) foreignLevels.pop()
      const headerText = node.tagName === 'header' ? visibleText(node) : ''
      const title = otherBusiness.test(headerText) ? headerText : level || /^(?:p|header)$/.test(marker.tagName) ? inlineText(marker) : ''
      if (otherBusiness.test(title)) foreignLevels.push(level)
      if (foreignLevels.length) continue
      if (officeSection.test(title)) {
        const next = nodes[i + 1]
        if (next && element(next) && /^(?:ul|ol)$/.test(next.tagName)) offices.push(...listOffices(next))
        if (level) for (let j = i + 1; j + 1 < nodes.length; j += 2) {
          const label = nodes[j], block = nodes[j + 1]
          if (!element(label) || !element(block) || headingLevel(label) <= level || !/^(?:p|address)$/.test(block.tagName)) break
          const heading = inlineText(label), address = inlineText(block)
          if (!heading || !address || otherBusiness.test(heading)) break
          offices.push({ heading, address })
        }
      }
      if (node.childNodes.length) pending.push(node)
    }
  }
  return offices.filter(({ heading, address }) => heading && address && !otherBusiness.test(`${heading} ${address}`))
}
