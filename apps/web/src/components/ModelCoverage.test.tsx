// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { demoInventory } from '@dcat/test-fixtures';
import type { InventorySnapshot } from '@dcat/core';
import { computeModelCoverage } from '../lib/modelCoverage.ts';
import { ModelCoverage } from './ModelCoverage.tsx';

afterEach(cleanup);

const field = (apiName: string) => ({ apiName, isPrimaryKey: false, provenance: demoInventory.dmos[0]!.provenance });

function inventoryWith(overrides: Partial<InventorySnapshot>): InventorySnapshot {
  return { ...demoInventory, ...overrides };
}

describe('computeModelCoverage', () => {
  const dmo = (apiName: string, fields: string[]) => ({ ...demoInventory.dmos[0]!, apiName, label: apiName, fields: fields.map(field) });
  const mapping = (targetObject: string, targetFields: string[]) => ({
    ...demoInventory.mappings[0]!,
    targetObject,
    fieldMappings: targetFields.map((targetField) => ({ sourceField: `s_${targetField}`, targetField })),
  });

  it('counts mapped fields per object, matching names case-insensitively, least covered first', () => {
    const result = computeModelCoverage(inventoryWith({
      dmos: [dmo('A__dlm', ['a', 'b', 'c', 'd']), dmo('B__dlm', ['x', 'y']), dmo('Unused__dlm', ['q'])],
      mappings: [mapping('a__DLM', ['A', 'B', 'ghost']), mapping('B__dlm', ['x', 'y'])],
    }));
    expect(result.rows.map((row) => [row.apiName, row.mapped, row.total])).toEqual([['A__dlm', 2, 4], ['B__dlm', 2, 2]]);
    expect(result).toMatchObject({ mapped: 4, total: 6, withoutMapping: 1 });
  });

  it('ignores objects with no fields and never divides by zero', () => {
    const result = computeModelCoverage(inventoryWith({ dmos: [dmo('Empty__dlm', [])], mappings: [mapping('Empty__dlm', ['x'])] }));
    expect(result).toEqual({ rows: [], mapped: 0, total: 0, withoutMapping: 0 });
  });
});

describe('ModelCoverage panel', () => {
  const gapped = (): InventorySnapshot => {
    const dmo = demoInventory.dmos[0]!;
    const fields = ['a', 'b', 'c'].map(field);
    return inventoryWith({
      dmos: [{ ...dmo, fields }],
      mappings: [{ ...demoInventory.mappings[0]!, targetObject: dmo.apiName, fieldMappings: [{ sourceField: 's', targetField: 'a' }] }],
    });
  };

  it('says so in one line when every mapped object is fully covered, instead of drawing full bars', () => {
    render(<ModelCoverage inventory={demoInventory} onFocusObject={vi.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent(/Every field on the \d+ mapped model objects? receives data/);
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('shows each object with a gap, with counts as text, and opens it in the explorer', () => {
    const onFocusObject = vi.fn();
    render(<ModelCoverage inventory={gapped()} onFocusObject={onFocusObject} />);
    const list = screen.getByRole('list', { name: 'Model objects by share of fields mapped' });
    const links = within(list).getAllByRole('link');
    expect(links.length).toBeGreaterThan(0);
    expect(links[0]).toHaveTextContent('1 of 3 fields · 33%');
    fireEvent.click(links[0]!);
    expect(onFocusObject).toHaveBeenCalledWith(expect.objectContaining({ kind: 'dmo' }));
  });

  it('renders nothing when no object has a mapping', () => {
    const { container } = render(<ModelCoverage inventory={inventoryWith({ mappings: [] })} onFocusObject={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});
