const TITLE = /^[A-Z][A-Za-z'’-]*(?: (?:&|\/|a|an|and|for|from|in|of|on|or|the|to|vs|with|\(?[A-Z][A-Za-z'’-]*\)?))*$/; // Title Case Words

/**
 * Models mark section titles in several ways: `## Title`, a bold line, or a bare line on its own.
 * Turn them all into markdown headings, so every report is laid out the same way.
 */
export function reportMarkdown(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const isBlank = (line) => !line?.trim();
  let inCode = false;
  return lines.map((raw, i) => {
    if (raw.trim().startsWith('```')) inCode = !inCode;
    if (inCode || raw.trim().startsWith('```')) return raw;
    const line = raw.replace(/<br\s*\/?>/gi, raw.trim().startsWith('|') ? '; ' : '  \n').replace(/^(\s*)•\s+/, '$1- ');
    const bold = line.match(/^\*\*([^*]+?):?\*\*:?\s*$/);
    if (bold) return `\n### ${bold[1].trim()}\n`;
    const bare = line.trimEnd();
    const isTitle = isBlank(lines[i - 1]) && isBlank(lines[i + 1]) && lines.slice(i + 1).some((l) => !isBlank(l))
      && bare.length <= 60 && TITLE.test(bare);
    return isTitle ? `### ${bare}` : line;
  }).join('\n').trim();
}
