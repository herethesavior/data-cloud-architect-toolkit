import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function readJsonc(path: string): Record<string, unknown> {
  const text = readFileSync(join(root, path), 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  return JSON.parse(text) as Record<string, unknown>;
}

describe('wrangler config parity', () => {
  it('standalone config matches the root worker-first and KV bindings', () => {
    const standalone = readJsonc('apps/hosted-worker/wrangler.jsonc');
    const production = readJsonc('wrangler.jsonc');

    const standaloneAssets = standalone.assets as { run_worker_first?: unknown };
    const productionAssets = production.assets as { run_worker_first?: unknown };
    expect(standaloneAssets.run_worker_first).toBe(productionAssets.run_worker_first);

    const standaloneKv = (standalone.kv_namespaces as Array<Record<string, unknown>>)[0]!;
    const productionKv = (production.kv_namespaces as Array<Record<string, unknown>>)[0]!;
    expect(standaloneKv.binding).toBe(productionKv.binding);
    expect(standaloneKv.id).toBe(productionKv.id);
    expect(standaloneKv.preview_id).toBe(productionKv.preview_id);
  });
});
