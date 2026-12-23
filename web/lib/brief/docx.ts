// An account brief as a Word document (#2350): Office Open XML parts in a zip, built here so the export needs no package.
// Headings use Word's built-in Title and Heading 1 styles and the document names its title and language, so a screen
// reader can move by heading and announce the file; every source is a real hyperlink beside the statement it backs.
import { crc32, deflateRawSync } from 'node:zlib'
import { BRIEF_SECTIONS, type AccountBrief, type BriefSection } from './account-brief.ts'

// XML 1.0 refuses most control characters; scraped page text can carry them, and one would make Word refuse the whole file.
const NOT_XML = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu
export const xmlText = (s: string): string => s.replace(NOT_XML, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

const run = (text: string, style?: string) => `<w:r>${style ? `<w:rPr><w:rStyle w:val="${style}"/></w:rPr>` : ''}<w:t xml:space="preserve">${xmlText(text)}</w:t></w:r>`
const para = (inner: string, style?: string, indent = false) =>
  `<w:p>${style || indent ? `<w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${indent ? '<w:ind w:left="360"/>' : ''}</w:pPr>` : ''}${inner}</w:p>`

const EMPTY: Record<BriefSection, string> = {
  why: 'Nothing in this section has a source page dazl could cite.',
  company: 'Nothing in this section has a source page dazl could cite.',
  contact: 'No contact with a source page is saved for this company.',
}

export function briefDocument(brief: AccountBrief, now: Date): { document: string; links: string[] } {
  const links: string[] = []
  const link = (url: string) => {
    links.push(url)
    return `<w:hyperlink r:id="rIdLink${links.length}" w:history="1">${run(url, 'Hyperlink')}</w:hyperlink>`
  }
  const body: string[] = [
    para(run(`Account brief: ${brief.company}`), 'Title'),
    para(run(`Prepared ${now.toISOString().slice(0, 10)} (UTC) from the research dazl saved for this lead. Each statement names the page it came from: open that page to check the statement before you rely on it.`)),
  ]
  for (const { key, title } of BRIEF_SECTIONS) {
    body.push(para(run(title), 'Heading1'))
    if (key === 'why') body.push(para(run(brief.eventDate ? `Event date: ${brief.eventDate}, as the source page shows it.` : 'Event date: not confirmed on the source page.')))
    const rows = brief.statements.filter(s => s.section === key)
    if (!rows.length) body.push(para(run(key === 'why' && brief.leftOutUnconfirmed ? 'Left out until you check this lead\'s source on its card.' : EMPTY[key])))
    for (const s of rows) body.push(para(run(s.text)), para(run('Source: ') + link(s.source), undefined, true))
  }
  body.push(para(run('What this brief leaves out'), 'Heading1'))
  if (brief.leftOutNoSource) body.push(para(run(`${brief.leftOutNoSource} ${brief.leftOutNoSource === 1 ? 'statement' : 'statements'} dazl saved had no page to check against, so this brief leaves ${brief.leftOutNoSource === 1 ? 'it' : 'them'} out.`)))
  if (brief.leftOutUnconfirmed) body.push(para(run('This lead is waiting for your review: nobody has confirmed that its proof page says what dazl read there, so its signal and quote are left out. Check the source on the lead card to include them.')))
  body.push(para(run('Match scores, grading notes, review reasons and your own notes are never part of a brief.')))
  body.push(para(run('dazl made this file for you only. It was not published, shared or sent.')))
  const document = `${HEAD}<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${body.join('')}`
    + '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
    + '</w:body></w:document>'
  return { document, links }
}

const STYLES = `${HEAD}<w:styles xmlns:w="${W}">`
  + '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault>'
  + '<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
  + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
  + '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:b/><w:sz w:val="40"/><w:szCs w:val="40"/></w:rPr></w:style>'
  + '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="360" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style>'
  + '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>'
  + '</w:styles>'

export function briefDocx(brief: AccountBrief, now: Date): Buffer {
  const { document, links } = briefDocument(brief, now)
  const rel = (id: string, type: string, target: string, external = false) =>
    `<Relationship Id="${id}" Type="${type}" Target="${xmlText(target)}"${external ? ' TargetMode="External"' : ''}/>`
  const parts: [string, string][] = [
    ['[Content_Types].xml', `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
      + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
      + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>'],
    ['_rels/.rels', `${HEAD}<Relationships xmlns="${PKG}">`
      + rel('rId1', `${R}/officeDocument`, 'word/document.xml') + rel('rId2', `${PKG}/metadata/core-properties`, 'docProps/core.xml') + '</Relationships>'],
    ['docProps/core.xml', `${HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">`
      + `<dc:title>${xmlText(`Account brief: ${brief.company}`)}</dc:title><dc:creator>dazl</dc:creator><dc:language>en-US</dc:language>`
      + `<dcterms:created xsi:type="dcterms:W3CDTF">${now.toISOString().replace(/\.\d{3}Z$/, 'Z')}</dcterms:created></cp:coreProperties>`],
    ['word/_rels/document.xml.rels', `${HEAD}<Relationships xmlns="${PKG}">${rel('rIdStyles', `${R}/styles`, 'styles.xml')}`
      + links.map((url, i) => rel(`rIdLink${i + 1}`, `${R}/hyperlink`, url, true)).join('') + '</Relationships>'],
    ['word/styles.xml', STYLES],
    ['word/document.xml', document],
  ]
  return zip(parts.map(([name, text]) => [name, Buffer.from(text, 'utf8')]), now)
}

// A plain zip archive (deflate, no zip64): enough for a document of a few hundred kilobytes.
export function zip(files: [string, Buffer][], now: Date): Buffer {
  const time = (now.getUTCHours() << 11) | (now.getUTCMinutes() << 5) | (now.getUTCSeconds() >> 1)
  const date = ((now.getUTCFullYear() - 1980) << 9) | ((now.getUTCMonth() + 1) << 5) | now.getUTCDate()
  const locals: Buffer[] = [], central: Buffer[] = []
  let offset = 0
  for (const [name, data] of files) {
    const packed = deflateRawSync(data), nameBytes = Buffer.from(name, 'utf8'), crc = crc32(data)
    const head = Buffer.alloc(30)
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6); head.writeUInt16LE(8, 8)
    head.writeUInt16LE(time, 10); head.writeUInt16LE(date, 12); head.writeUInt32LE(crc, 14)
    head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(nameBytes.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x0800, 8)
    entry.writeUInt16LE(8, 10); entry.writeUInt16LE(time, 12); entry.writeUInt16LE(date, 14); entry.writeUInt32LE(crc, 16)
    entry.writeUInt32LE(packed.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(nameBytes.length, 28)
    entry.writeUInt32LE(offset, 42)
    locals.push(head, nameBytes, packed); central.push(entry, nameBytes)
    offset += head.length + nameBytes.length + packed.length
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, dir, end])
}
