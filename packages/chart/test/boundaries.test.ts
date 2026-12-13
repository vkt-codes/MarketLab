import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
  );
}

describe('Library boundaries', () => {
  it('has zero runtime dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>;
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(pkg.peerDependencies ?? {}).toEqual({});
  });

  it('imports only its own files (no data source, server or demo code)', () => {
    const src = join(root, 'src');
    for (const f of files(src)) {
      const specs = [...readFileSync(f, 'utf8').matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)].map((m) => m[1]);
      for (const s of specs) {
        expect(s, f).toMatch(/^\.{1,2}\//);
        // A relative path must still resolve inside the library.
        expect(resolve(dirname(f), s).startsWith(src), `${f} -> ${s}`).toBe(true);
      }
    }
  });

  /**
   * Layers and the only directions they may depend in. Anything else is a design break:
   *   types <- math <- data <- state <- render (types only), index (the adapter)
   *   input knows nothing of the core.
   */
  it('layers depend only downwards', () => {
    const src = join(root, 'src');
    const layerOf = (file: string): string => {
      const rel = file.slice(src.length + 1).replace(/\\/g, '/');
      if (rel === 'core/types.ts' || rel === 'core/index.ts') return rel === 'core/types.ts' ? 'types' : 'core-index';
      const m = /^core\/(math|data|state)\//.exec(rel);
      if (m) return m[1];
      if (rel.startsWith('render/')) return 'render';
      if (rel.startsWith('input/')) return 'input';
      return 'adapter';
    };
    const allowed: Record<string, string[]> = {
      types: [],
      math: ['types', 'math'],
      data: ['types', 'math', 'data'],
      state: ['types', 'math', 'data', 'state'],
      render: ['types', 'state', 'render'],
      input: ['input'],
      'core-index': ['types', 'math', 'data', 'state'],
      adapter: ['types', 'math', 'data', 'state', 'render', 'input', 'core-index'],
    };
    const edges: string[] = [];
    for (const f of files(src)) {
      const text = readFileSync(f, 'utf8');
      for (const m of text.matchAll(/^(import|export)\s+(type\s+)?[^'"]*from\s+'([^']+)'/gm)) {
        const target = resolve(dirname(f), m[3]);
        const from = layerOf(f);
        const to = layerOf(target);
        edges.push(`${from}->${to}`);
        expect(allowed[from], `${f} -> ${m[3]} (${from} -> ${to})`).toContain(to);
        // Rendering may only use core *types* (the Frame contract), never core code.
        if (from === 'render' && to !== 'render') expect(m[2], `${f}: use "import type" for ${m[3]}`).toBeTruthy();
      }
    }
    // The test is not vacuous: these edges exist.
    for (const e of ['math->types', 'data->math', 'state->data', 'render->state']) expect(edges).toContain(e);
  });

  it('core does not import rendering or input (resolved paths, any depth)', () => {
    const src = join(root, 'src');
    const banned = [join(src, 'render'), join(src, 'input'), join(src, 'index.ts')];
    let checked = 0;
    for (const f of files(join(src, 'core'))) {
      for (const m of readFileSync(f, 'utf8').matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)) {
        const target = resolve(dirname(f), m[1]);
        for (const b of banned) expect(target.startsWith(b), `${f} -> ${m[1]}`).toBe(false);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(10); // not vacuous: core files do import each other
  });
});
