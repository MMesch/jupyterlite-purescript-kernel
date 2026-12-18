// Record types as purs prints them, for completing record fields (`person.na` + Tab).

/**
 * The labels of a record type as purs prints it (`{ born :: Int, name :: String }`, also open
 * rows `{ name :: String | r }` and nested records); [] for other types.
 */
export function recordLabels(type: string): string[] {
  const t = type.trim().replace(/^forall [^.]*\.\s*/, '');
  if (!t.startsWith('{')) return [];
  const labels: string[] = [];
  let depth = 0;
  // labels are the names before `::` directly inside the outer braces
  const re = /[{}()[\]]|([A-Za-z_][\w']*|"[^"]*")\s*::/g;
  for (const m of t.matchAll(re)) {
    const tok = m[0];
    if (tok === '{' || tok === '(' || tok === '[') depth++;
    else if (tok === '}' || tok === ')' || tok === ']') depth--;
    else if (depth === 1 && m[1] && !m[1].startsWith('"')) labels.push(m[1]);
  }
  return labels;
}
