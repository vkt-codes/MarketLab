import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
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

  it('imports only its own files', () => {
    for (const f of files(join(root, 'src'))) {
      const specs = [...readFileSync(f, 'utf8').matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
      for (const s of specs) expect(s, f).toMatch(/^\.{1,2}\//);
    }
  });

  it('core does not import rendering or input', () => {
    for (const f of files(join(root, 'src', 'core'))) {
      expect(readFileSync(f, 'utf8'), f).not.toMatch(/from\s+'\.\.\/(render|input)/);
    }
  });
});
