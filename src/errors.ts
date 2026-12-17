// Readable compile errors: purs prints positions in its file naming (cells/cell-5.purs:2:5 - 2:11
// (line 2, column 5 - line 2, column 11)), the REPL's internal module ($PSCI) and long
// documentation footers. This rewrites them for notebooks and extracts a one-line summary.

const ANSI = /\u001b\[[0-9;]*m/g;

/** Where a source file comes from, in the notebook's terms. */
function place(file: string): string {
  let m = file.match(/^cells\/cell-(\d+)\.purs$/);
  if (m) return `cell [${m[1]}]`;
  m = file.match(/^files\/(.+)$/);
  if (m) return m[1];
  m = file.match(/^user\/(.+)\.purs$/);
  if (m) return `module ${m[1]}`;
  return file;
}

/** The full message, rewritten (colours kept: JupyterLab renders them in tracebacks). */
export function formatCompileError(text: string): string {
  return text
    .split('\n')
    .filter(line => !/^\s*in module (\u001b\[[0-9;]*m)?\$PSCI(\u001b\[[0-9;]*m)?\s*$/.test(line))
    .filter(line => !/^\s*at <internal>:0:0/.test(line))
    .map(line => line.replace(
      /^(\s*)at (\S+?):(\d+):(\d+) - \d+:\d+(?: \(line \d+, column \d+ - line \d+, column \d+\))?\s*$/,
      (_, indent: string, file: string, l: string, c: string) => `${indent}at ${place(file)}, line ${l}, column ${c}`))
    .join('\n')
    .replace(/See (https:\/\/\S+) for more information,\s*\n\s*or to contribute content related to this error\./g, 'See $1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * A one-line summary for the error's evalue: the first paragraph of the first message, without
 * colours. (purs pads type displays with coloured blank lines; only truly empty lines end a
 * paragraph.)
 */
export function summarizeCompileError(text: string): string {
  const lines = text.split('\n');
  const start = lines.findIndex(l => /^\s*at \S+:\d+:\d+/.test(l.replace(ANSI, '')));
  const body: string[] = [];
  for (const line of lines.slice(start >= 0 ? start + 1 : 0)) {
    const plain = line.replace(ANSI, '').trim();
    if (/^See https?:/.test(plain) || /^(Error|Warning) \d+ of \d+/.test(plain)) break;
    if (/^(Error found:|in module )/.test(plain)) continue;
    if (!line.trim()) {
      if (body.length) break;  // end of the first paragraph
      continue;
    }
    if (plain) body.push(plain);
  }
  // purs continues some messages without an empty line; cut at its usual follow-up phrases
  const summary = body.join(' ').replace(/\s+/g, ' ').trim()
    .replace(/\s+(The following instance|while checking|while inferring|in value declaration|in type class instance)\b.*$/, '');
  return summary.length > 160 ? summary.slice(0, 157) + '...' : summary || 'compile error';
}

/**
 * A one-line summary of a runtime error: its first line, but for a Python exception (pyjs'
 * PythonError, whose message is the traceback) the traceback's last line, e.g.
 * "ZeroDivisionError: division by zero".
 */
export function summarizeRuntimeError(text: string): string {
  const lines = text.split('\n');
  if (/^PythonError\b/.test(lines[0])) {
    const end = lines.findIndex(line => /^\s+at /.test(line));
    const traceback = (end < 0 ? lines : lines.slice(0, end)).filter(line => line.trim());
    return traceback.at(-1)?.trim() ?? lines[0];
  }
  return lines[0];
}
