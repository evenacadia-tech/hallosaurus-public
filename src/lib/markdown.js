function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function inline(s) {
  s = esc(s)
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>')
  s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  s = s.replace(/__(.+?)__/g, '<strong>$1</strong>')
  s = s.replace(/\*(.+?)\*/g, '<em>$1</em>')
  s = s.replace(/_(.+?)_/g, '<em>$1</em>')
  s = s.replace(/~~(.+?)~~/g, '<s>$1</s>')
  s = s.replace(/\[([^\]]{1,500})\]\(([^)]{1,2000})\)/g, '<a href="$2" target="_blank">$1</a>')
  return s
}

function parseCodeBlock(lines, i) {
  let code = ''
  i++
  while (i < lines.length && !lines[i].startsWith('```')) {
    code += esc(lines[i]) + '\n'
    i++
  }
  return { html: `<pre><code>${code.trimEnd()}</code></pre>`, next: i + 1 }
}

function parseList(lines, i, pattern, tag, stripPattern) {
  let html = `<${tag}>`
  while (i < lines.length && pattern.test(lines[i])) {
    html += `<li>${inline(lines[i].replace(stripPattern, ''))}</li>`
    i++
  }
  html += `</${tag}>`
  return { html, next: i }
}

function parseLine(l) {
  const hm = l.match(/^(#{1,3})\s+(.+)/)
  if (hm) return `<h${hm[1].length}>${inline(hm[2])}</h${hm[1].length}>`
  if (/^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(l)) return '<hr>'
  if (l.startsWith('> ')) return `<blockquote>${inline(l.slice(2))}</blockquote>`
  if (!l.trim()) return null
  return `<p>${inline(l)}</p>`
}

export function parseMd(src) {
  src = src.replace(/^---[\s\S]*?---\n*/, '')
  let html = ''
  const lines = src.split('\n')
  let i = 0
  while (i < lines.length) {
    const l = lines[i]
    if (l.startsWith('```')) {
      const block = parseCodeBlock(lines, i)
      html += block.html; i = block.next; continue
    }
    if (/^[-*]\s/.test(l)) {
      const list = parseList(lines, i, /^[-*]\s/, 'ul', /^[-*]\s+/)
      html += list.html; i = list.next; continue
    }
    if (/^\d+\.\s/.test(l)) {
      const list = parseList(lines, i, /^\d+\.\s/, 'ol', /^\d+\.\s+/)
      html += list.html; i = list.next; continue
    }
    const result = parseLine(l)
    if (result !== null) html += result
    i++
  }
  return html
}

export { esc as escapeHtml }
