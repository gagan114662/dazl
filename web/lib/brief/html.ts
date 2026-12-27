import { BRIEF_SECTIONS, briefEventDateText, checkableSource, type AccountBrief } from './account-brief.ts'
import { xmlText as escapeText } from './docx.ts'

export function briefHtml(brief: AccountBrief, leadId: string): string {
  const title = escapeText(`Account brief: ${brief.company}`)
  const sections = BRIEF_SECTIONS.map(({ key, title }) => {
    const rows = brief.statements.filter(statement => statement.section === key).flatMap(statement => {
      const source = checkableSource(statement.source)
      if (!source) return []
      const href = escapeText(source)
      const date = statement.date ? ` <time datetime="${escapeText(statement.date)}">${escapeText(statement.date)}</time>` : ''
      return [`<li><p>${escapeText(statement.text)}${date}</p><a class="source" href="${href}" rel="noreferrer">${href}</a></li>`]
    })
    const empty = key === 'why' && brief.leftOutUnconfirmed
      ? 'Check the source on the lead before using its signal or quote.'
      : 'No sourced facts are saved in this section.'
    const dateStatus = key === 'why' ? `<p>${escapeText(briefEventDateText(brief.eventDate))}</p>` : ''
    return `<section><h2>${title}</h2>${dateStatus}${rows.length ? `<ul>${rows.join('')}</ul>` : `<p>${empty}</p>`}</section>`
  })
  const leftOut = brief.leftOutNoSource
    ? `<p>Statements with no checkable source were left out (${brief.leftOutNoSource}).</p>` : ''
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<link rel="stylesheet" href="/lead-brief.css">
</head>
<body><main>
<nav aria-label="Brief actions">
<a href="/app/leads/${encodeURIComponent(leadId)}">Back to lead</a>
<a href="/api/leads/${encodeURIComponent(leadId)}/brief">Download Word</a>
</nav>
<h1>${title}</h1>
<p class="print-help">Use your browser’s Print command to print this brief or save it as a PDF.</p>
${sections.join('')}
${leftOut}
</main></body>
</html>`
}
