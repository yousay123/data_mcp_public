// Preserve the original text; only separate pipe-table rows from following text.
export function separateTableNotes(markdown) {
  const result = [];
  let fence = null, previousTable = false, previousEnding = '\n';
  for (const line of markdown.split(/(?<=\n)/u)) {
    const content = line.replace(/\r?\n$/u, '');
    if (fence) {
      result.push(line);
      if (fence.test(content)) fence = null;
      previousTable = false;
      continue;
    }
    if (previousTable && content.trim() && !content.startsWith('|')) result.push(previousEnding);
    result.push(line);
    const opening = /^ {0,3}(`{3,}|~{3,})/u.exec(content);
    if (opening) fence = new RegExp(`^ {0,3}${opening[1][0]}{${opening[1].length},}[ \\t]*$`, 'u');
    previousTable = !fence && content.startsWith('|');
    previousEnding = line.endsWith('\r\n') ? '\r\n' : '\n';
  }
  return result.join('');
}
