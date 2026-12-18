// %model: the structure of the notebook's modules as diagrams (Mermaid, which JupyterLab renders)
// or JSON, from the REPL core's "model" request (repl-core/app-repl/Main.hs). No JupyterLab code
// here (unit-tested: test/model.test.mjs).

export interface IModelValue {
  name: string;
  type: string;
  refs: string[];
}

export interface IModelType {
  name: string;
  kind: 'data' | 'newtype' | 'synonym' | 'foreign';
  params?: string[];
  constructors?: { name: string; fields: string[]; refs: string[] }[];
  type?: string;
  refs?: string[];
}

export interface IModelModule {
  name: string;
  imports: string[];
  types: IModelType[];
  classes: { name: string; params: string[]; superclasses: string[]; members: IModelValue[] }[];
  instances: { class: string; types: string[]; refs: string[] }[];
  values: IModelValue[];
}

export interface IModel {
  modules: IModelModule[];
}

const id = (module: string, name: string) => `${module}_${name}`.replace(/[^A-Za-z0-9_]/g, '_');

/** Text inside a class box: no characters that Mermaid's class syntax treats specially. */
function label(text: string): string {
  return text
    .replace(/->/g, '→').replace(/=>/g, '⇒')
    .replace(/[{]/g, '❴').replace(/[}]/g, '❵')
    .replace(/</g, '‹').replace(/>/g, '›')
    .replace(/"/g, "'").replace(/~/g, '∼');
}

/** Types defined by the model's modules (and classes), by name and by qualified name. */
function resolver(model: IModel): (ref: string, from: string) => string | undefined {
  const defined = new Map<string, string>();  // "Module.Name" -> node id
  for (const m of model.modules) {
    for (const t of m.types) defined.set(`${m.name}.${t.name}`, id(m.name, t.name));
    for (const c of m.classes) defined.set(`${m.name}.${c.name}`, id(m.name, c.name));
  }
  return (ref, from) => {
    if (defined.has(ref)) return defined.get(ref);
    if (ref.includes('.')) return undefined;
    // unqualified (signatures as written): the same module first, then any model module
    return defined.get(`${from}.${ref}`) ??
      model.modules.map(m => defined.get(`${m.name}.${ref}`)).find(Boolean);
  };
}

/** A Mermaid class diagram: types, classes and functions per module, and how they refer to each other. */
export function classDiagram(model: IModel, only?: string[]): string {
  const modules = model.modules.filter(m => !only?.length || only.includes(m.name));
  const resolve = resolver(model);
  const lines = ['classDiagram'];
  const edges = new Set<string>();
  const edge = (from: string, arrow: string, ref: string, module: string, text = '') => {
    const to = resolve(ref, module);
    if (to && to !== from) edges.add(`  ${from} ${arrow} ${to}${text ? ` : ${label(text)}` : ''}`);
  };
  for (const m of modules) {
    lines.push(`  namespace ${id(m.name, '').replace(/_$/, '')} {`);
    for (const t of m.types) {
      const node = id(m.name, t.name);
      const params = t.params?.length ? ' ' + t.params.join(' ') : '';
      lines.push(`    class ${node}["${label(t.name + params)}"] {`, `      <<${t.kind}>>`);
      if (t.kind === 'synonym' && t.type) {
        // a record: one line per field; otherwise the type it stands for
        const fields = t.type.match(/^\{ (.*) \}$/)?.[1].split(/, (?=[a-z_][\w']* ::)/);
        for (const f of fields ?? [t.type]) lines.push(`      ${label(f)}`);
        for (const r of t.refs ?? []) edge(node, '-->', r, m.name);
      }
      for (const c of t.constructors ?? []) {
        lines.push(`      ${label(c.fields.length ? `${c.name} ${c.fields.map(f => (/\s/.test(f) && !/^[({[]/.test(f) ? `(${f})` : f)).join(' ')}` : c.name)}`);
        for (const r of c.refs) edge(node, '-->', r, m.name);
      }
      for (const i of m.instances.filter(i => resolve(i.refs[0] ?? '', m.name) === node)) {
        lines.push(`      ${label(`instance ${i.class.split('.').pop()}`)}`);
      }
      lines.push('    }');
    }
    for (const c of m.classes) {
      const node = id(m.name, c.name);
      lines.push(`    class ${node}["${label([c.name, ...c.params].join(' '))}"] {`, '      <<interface>>');
      for (const member of c.members) {
        lines.push(`      ${label(`${member.name} :: ${member.type}`)}`);
        for (const r of member.refs) edge(node, '..>', r, m.name);
      }
      lines.push('    }');
      for (const s of c.superclasses) edge(node, '--|>', s, m.name);
    }
    if (m.values.length) {
      const node = id(m.name, 'functions');
      lines.push(`    class ${node}["${label(m.name)}"] {`, '      <<functions>>');
      for (const v of m.values) {
        lines.push(`      ${label(`${v.name} :: ${v.type}`)}`);
        for (const r of v.refs) edge(node, '..>', r, m.name);
      }
      lines.push('    }');
    }
    lines.push('  }');
    // instances of the model's own classes: the type implements the class
    for (const i of m.instances) {
      const cls = resolve(i.class, m.name);
      const type = resolve(i.refs[0] ?? '', m.name);
      if (cls && type) edges.add(`  ${cls} <|.. ${type}`);
    }
  }
  return [...lines, ...edges].join('\n');
}

/** A Mermaid flowchart of the modules and what they import (other modules in grey). */
export function moduleGraph(model: IModel): string {
  const own = new Set(model.modules.map(m => m.name));
  const node = (name: string) => id(name, '').replace(/_$/, '');
  const lines = ['flowchart LR'];
  const others = new Set<string>();
  for (const m of model.modules) {
    lines.push(`  ${node(m.name)}["${label(m.name)}"]`);
    for (const i of m.imports) {
      if (!own.has(i)) others.add(i);
      lines.push(`  ${node(m.name)} --> ${node(i)}`);
    }
  }
  for (const o of others) lines.push(`  ${node(o)}["${label(o)}"]:::other`);
  lines.push('  classDef other fill:#eee,stroke:#bbb,color:#666');
  return lines.join('\n');
}

interface IBind {
  identifier?: string;
  expression?: any;
  annotation?: { sourceSpan?: { start: number[] } };
}

/** A module's CoreFn as the compiler writes it (corefn.json); only the parts read here. */
export interface ICoreFn {
  moduleName: string[];
  decls: (IBind & { binds?: IBind[] })[];
}

const cellModule = /^PSCI\.Cell(\d+)$/;
/** The notebook's cell modules count as one module, Notebook. */
const modelModule = (name: string) => (cellModule.test(name) ? 'Notebook' : name);

/** Top-level functions they refer to: Var nodes with a module (not constructors). */
function references(expression: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(expression)) {
    for (const x of expression) references(x, found);
  } else if (expression && typeof expression === 'object') {
    const e = expression as any;
    const meta = e.annotation?.meta?.metaType;
    if (e.type === 'Var' && e.value?.moduleName && meta !== 'IsConstructor' && meta !== 'IsNewtype') {
      found.add(`${modelModule(e.value.moduleName.join('.'))}.${e.value.identifier}`);
    }
    for (const v of Object.values(e)) if (v && typeof v === 'object') references(v, found);
  }
  return found;
}

const generated = (d: IBind) => {
  const start = d.annotation?.sourceSpan?.start;
  return !!start && start[0] === 0 && start[1] === 0;
};

/**
 * A Mermaid flowchart of which top-level function calls (refers to) which, in the model's modules
 * (the notebook's definitions as Notebook, each in its latest version); calls into libraries are
 * left out. With root ("report", "Shop.total"): only what it reaches. Throws for an unknown root.
 */
export function callGraph(model: IModel, corefns: Record<string, ICoreFn>, root?: string): string {
  const own = new Set(model.modules.map(m => m.name));
  const members = new Set(model.modules.flatMap(m => m.classes.flatMap(c => c.members.map(x => `${m.name}.${x.name}`))));
  const instances = new Set(model.modules.flatMap(m => m.instances.map(i => `${m.name}.${(i as any).name}`)));
  const visible = new Set(model.modules.flatMap(m => m.values.map(v => `${m.name}.${v.name}`)));
  // declarations by qualified name; for the notebook the latest cell module defining a name wins
  const decls = new Map<string, { expression: unknown; cell: number }>();
  for (const [name, core] of Object.entries(corefns)) {
    const module = modelModule(name);
    if (!own.has(module)) continue;
    const cell = Number(cellModule.exec(name)?.[1] ?? 0);
    const binds = core.decls.flatMap<IBind>(d => d.binds ?? [d]);
    for (const d of binds) {
      const id = d.identifier ?? '';
      const key = `${module}.${id}`;
      // values start lowercase (constructors, also of newtypes, uppercase); no compiler internals
      if (!/^[a-z_]/.test(id) || id.includes('$') || instances.has(key)) continue;
      // no bindings the compiler made (its common subexpression pass floats class member lookups
      // like `eq1 = eq dict` to the top level); they have no place in the source
      if (generated(d)) continue;
      if (module === 'Notebook' && !visible.has(key) && !members.has(key)) continue;  // shadowed
      if ((decls.get(key)?.cell ?? -1) < cell) decls.set(key, { expression: d.expression, cell });
    }
  }
  const edges = new Map<string, Set<string>>();
  for (const [key, d] of decls) {
    edges.set(key, new Set([...references(d.expression)].filter(r => r !== key && decls.has(r))));
  }
  let keep = new Set(decls.keys());
  if (root) {
    const start = decls.has(root) ? [root] : [...decls.keys()].filter(k => k.endsWith(`.${root}`));
    if (!start.length) throw new Error(`no function ${root} in ${[...own].join(', ')}`);
    keep = new Set(start);
    const queue = [...start];
    while (queue.length) for (const to of edges.get(queue.shift()!) ?? []) if (!keep.has(to)) { keep.add(to); queue.push(to); }
  }
  const node = (key: string) => id(key.slice(0, key.lastIndexOf('.')), key.slice(key.lastIndexOf('.') + 1));
  const lines = ['flowchart LR'];
  for (const m of model.modules) {
    const keys = [...keep].filter(k => k.startsWith(`${m.name}.`));
    if (!keys.length) continue;
    lines.push(`  subgraph ${id(m.name, '').replace(/_$/, '')}["${label(m.name)}"]`);
    for (const k of keys) lines.push(`    ${node(k)}["${label(k.slice(m.name.length + 1))}"]${members.has(k) ? ':::member' : ''}`);
    lines.push('  end');
  }
  for (const from of keep) for (const to of edges.get(from) ?? []) if (keep.has(to)) lines.push(`  ${node(from)} --> ${node(to)}`);
  lines.push('  classDef member fill:#fff,stroke-dasharray:4 3');
  return lines.join('\n');
}
