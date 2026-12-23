// Files a workspace would really keep (#2591 row 7): the Word and CSV account brief dazl itself makes from the anonymised
// funding post in test/fixtures/lead-dates-2250, a workbook listing the company's domain in the shape the CSV domain import
// reads, and a one-page PDF. Each is a complete file that its own software opens.
import { readFileSync } from 'node:fs'
import { accountBrief, briefCsvRows, BRIEF_CSV_COLUMNS, type BriefLead } from '../../lib/brief/account-brief.ts'
import { briefDocx, zip } from '../../lib/brief/docx.ts'
import { toCsv } from '../../lib/scan/csv.ts'

const post = JSON.parse(readFileSync(new URL('../fixtures/lead-dates-2250/funding-blog.json', import.meta.url), 'utf8')) as { url: string; company: string }
const NOW = new Date('2026-12-23T16:00:00Z')
const lead: BriefLead = {
  company: post.company, company_domain: 'fieldcrew.example', source_kind: 'discover', name: null,
  signal: 'Fieldcrew raised a $10M Series A led by Harbor Point Capital.', source_url: post.url,
  evidence_excerpt: "I'm proud to announce Fieldcrew's $10M Series A led by Harbor Point Capital",
  event_date: '2026-03-25', event_date_proof: 'page_bound', review_reason: null, human_confirmed_at: null,
}
const brief = accountBrief(lead, [], { now: NOW })

export const briefWord = (): Buffer => briefDocx(brief, NOW)
export const briefSheet = (): Buffer => Buffer.from(toCsv(briefCsvRows(brief), BRIEF_CSV_COLUMNS), 'utf8')

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
const DOC = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const cell = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`
// extra: parts added to the archive as they are, such as the macro part a macro-enabled workbook carries
export function domainWorkbook(extra: [string, Buffer][] = []): Buffer {
  return zip([
    ['[Content_Types].xml', `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
    ['_rels/.rels', `${HEAD}<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${DOC}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `${HEAD}<workbook xmlns="${MAIN}" xmlns:r="${DOC}"><sheets><sheet name="Accounts" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${HEAD}<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${DOC}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`],
    ['xl/worksheets/sheet1.xml', `${HEAD}<worksheet xmlns="${MAIN}"><sheetData><row r="1">${cell('A1', 'Company domain')}</row><row r="2">${cell('A2', 'fieldcrew.example')}</row></sheetData></worksheet>`],
  ].map(([name, text]) => [name, Buffer.from(text, 'utf8')] as [string, Buffer]).concat(extra), NOW)
}

// A one-page PDF 1.4 with its cross-reference table at the byte offsets it names.
export function onePagePdf(): Buffer {
  const text = 'BT /F1 18 Tf 72 720 Td (Fieldcrew account plan) Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((o, i) => { offsets.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n` })
  const xref = Buffer.byteLength(out)
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(n => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}`
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}
