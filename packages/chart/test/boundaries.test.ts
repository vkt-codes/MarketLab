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

  it('core does not import rendering or input', () => {
    for (const f of files(join(root, 'src', 'core'))) {
      expect(readFileSync(f, 'utf8'), f).not.toMatch(/from\s+'\.\.\/(render|input)/);
    }
  });
});
