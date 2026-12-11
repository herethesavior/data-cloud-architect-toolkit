import { describe, expect, it } from 'vitest';
import { demoInventory } from '@dcat/test-fixtures';
import {
  buildErdLayout,
  exportErdMermaid,
  exportErdSvg,
  exportInventoryCsv,
  exportInventoryMarkdown,
} from './index.ts';

const palette = {
  surface: 'surface',
  surfaceAlt: 'surfaceAlt',
  ink: 'ink',
  inkSoft: 'inkSoft',
  inkFaint: 'inkFaint',
  line: 'line',
  brand: 'brand',
  brandSoft: 'brandSoft',
  warning: 'warning',
  success: 'success',
};

describe('inventory exporters', () => {
  it('writes dictionary rows for both object families', () => {
    const csv = exportInventoryCsv(demoInventory);
    expect(csv).toContain('Object type,Object API name');
    expect(csv).toContain('DLO,Account_DLO__dll');
    expect(csv).toContain('DMO,Account_DMO__dlm');
  });

  it('escapes commas and quotes in CSV values', () => {
    const field = demoInventory.dlos[0]!.fields[0]!;
    const inventory = {
      ...demoInventory,
      dlos: [{ ...demoInventory.dlos[0]!, fields: [{ ...field, description: 'Has, comma and "quote"' }] }],
    };
    expect(exportInventoryCsv(inventory)).toContain('"Has, comma and ""quote"""');
  });

  it('neutralizes spreadsheet formulas in exported CSV values', () => {
    const field = demoInventory.dlos[0]!.fields[0]!;
    const inventory = {
      ...demoInventory,
      dlos: [{ ...demoInventory.dlos[0]!, fields: [{ ...field, description: '=HYPERLINK("http://evil","click")' }] }],
    };
    expect(exportInventoryCsv(inventory)).toContain(`"'=HYPERLINK(""http://evil"",""click"")"`);
  });

  it('writes a readable markdown inventory', () => {
    const markdown = exportInventoryMarkdown(demoInventory);
    expect(markdown).toContain('# demo-uat — Data 360 inventory');
    expect(markdown).toContain('## Data Spaces');
    expect(markdown).toContain('Account_DMO__dlm');
    expect(markdown).toContain('Review before sharing');
  });

  it('escapes backslashes, carriage returns, and raw HTML in markdown cells', () => {
    const inventory = structuredClone(demoInventory);
    inventory.dataSpaces[0]!.description = 'a\\|b <img src=x onerror=alert(1)>\rsecond line';
    const markdown = exportInventoryMarkdown(inventory);
    // A literal backslash before a pipe must survive as text, not become an
    // escaped backslash followed by a column delimiter.
    expect(markdown).toContain('a\\\\\\|b');
    expect(markdown).not.toContain('<img src=x onerror=alert(1)>');
    expect(markdown).not.toContain('\rsecond line');
    expect(markdown).toContain('second line');
  });

  it('marks a field as a foreign key in Mermaid when only its label matches the join field', () => {
    const inventory = structuredClone(demoInventory);
    const order = inventory.dmos.find((object) => object.apiName === 'Order_DMO__dlm')!;
    const accountField = order.fields.find((field) => field.apiName === 'AccountId')!;
    order.fields = [
      { ...accountField, apiName: 'AccountRef', label: 'Account' },
      ...order.fields,
    ];
    inventory.relationships = [{
      ...inventory.relationships[0]!,
      id: 'label-join-test',
      source: 'Order_DMO__dlm',
      target: 'Account_DMO__dlm',
      label: 'Account',
    }];

    const mermaid = exportErdMermaid(inventory);
    expect(mermaid).toContain('AccountRef FK');
  });

  it('draws self-relationships as loops outside the node instead of through it', () => {
    const inventory = structuredClone(demoInventory);
    inventory.relationships = [{
      ...inventory.relationships[0]!,
      id: 'self-loop-test',
      source: 'Account_DMO__dlm',
      target: 'Account_DMO__dlm',
      label: 'ParentAccount',
    }];

    const layout = buildErdLayout(inventory);
    const node = layout.nodes.find((candidate) => candidate.apiName === 'Account_DMO__dlm')!;
    const edge = layout.edges[0]!;
    const pathYs = edge.path.match(/-?\d+(\.\d+)?/g)?.map(Number).filter((_, index) => index % 2 === 1) ?? [];
    expect(Math.min(...pathYs)).toBeLessThan(node.y);
    expect(edge.labelY).toBeLessThan(node.y);
  });

  it('separates parallel relationships between the same pair of objects', () => {
    const inventory = structuredClone(demoInventory);
    const first = inventory.relationships[0]!;
    inventory.relationships = [
      { ...first, id: 'parallel-1', label: 'Primary' },
      { ...first, id: 'parallel-2', label: 'Secondary' },
    ];

    const layout = buildErdLayout(inventory);
    expect(layout.edges).toHaveLength(2);
    expect(new Set(layout.edges.map((edge) => edge.path)).size).toBe(2);
  });

  it('lays out only relationships whose objects exist', () => {
    const layout = buildErdLayout(demoInventory);
    expect(layout.nodes).toHaveLength(demoInventory.dmos.length);
    expect(layout.nodes).toHaveLength(8);
    expect(layout.edges).toHaveLength(demoInventory.relationships.length);
    expect(layout.edges).toHaveLength(10);
  });

  it('keeps relationships whose endpoints differ only in casing from DMO names', () => {
    const inventory = structuredClone(demoInventory);
    inventory.relationships = inventory.relationships.map((relationship) => ({
      ...relationship,
      source: relationship.source.toLowerCase(),
      target: relationship.target.toUpperCase(),
    }));

    const layout = buildErdLayout(inventory);
    expect(layout.edges).toHaveLength(demoInventory.relationships.length);

    const mermaid = exportErdMermaid(inventory);
    expect(mermaid).toContain(`and ${demoInventory.relationships.length} relationships.`);
  });

  it('prefers an exact join-field match over an earlier suffix match in Mermaid FK keys', () => {
    const inventory = structuredClone(demoInventory);
    const order = inventory.dmos.find((object) => object.apiName === 'Order_DMO__dlm')!;
    const accountField = order.fields.find((field) => field.apiName === 'AccountId')!;
    order.fields = [{ ...accountField, apiName: 'ExternalAccountId' }, ...order.fields];

    const mermaid = exportErdMermaid(inventory);
    expect(mermaid).toContain('String AccountId FK');
    expect(mermaid).not.toContain('String ExternalAccountId FK');
  });

  it('keeps demo edge labels clear of object boxes', () => {
    const layout = buildErdLayout(demoInventory);
    const overlaps = layout.edges.filter((edge) => {
      const width = Math.max(28, edge.label.length * 6);
      const box = {
        x: edge.labelX - width / 2,
        y: edge.labelY - 12,
        width,
        height: 22,
      };
      return layout.nodes.some((node) =>
        box.x < node.x + node.width && box.x + box.width > node.x
        && box.y < node.y + node.height && box.y + box.height > node.y);
    });

    expect(overlaps.map((edge) => edge.id)).toEqual([]);
  });

  it('exports an ERD with certainty encoded in the stroke', () => {
    const svg = exportErdSvg(demoInventory, palette);
    expect(svg).toContain('Account_DMO__dlm');
    expect(svg).toContain('stroke-dasharray="6 5"');
    expect(svg).toContain('Confirmed');
  });

  it('can export only confirmed relationships', () => {
    const svg = exportErdSvg(demoInventory, palette, 'confirmed');
    expect(svg).toContain('Account Contact');
    expect(svg).not.toContain('>ContactId<');
    expect(svg).not.toContain('>AccountId<');
    expect(svg.match(/stroke-dasharray="6 5"/g)).toHaveLength(1);
  });

  it('writes a portable Mermaid ER definition with accessible metadata', () => {
    const mermaid = exportErdMermaid(demoInventory);
    expect(mermaid).toContain('erDiagram');
    expect(mermaid).toContain('accTitle: Data 360 entity relationships for demo-uat');
    expect(mermaid).toContain('accDescr: 8 data model objects and 10 relationships.');
    expect(mermaid).toContain('direction LR');
    expect(mermaid).toContain('Account_DMO__dlm["Account DMO"]');
    expect(mermaid).toContain('String Id PK');
    expect(mermaid).toContain('String PrimaryCampaignId FK');
    expect(mermaid).toContain('Contact_DMO__dlm }o--|| Account_DMO__dlm : "Account Contact"');
  });

  it('keeps Mermaid certainty and filtering explicit', () => {
    const confirmed = exportErdMermaid(demoInventory, 'confirmed');
    expect(confirmed).toContain('4 source-confirmed');
    expect(confirmed).not.toContain('(inferred)');
    expect(confirmed).not.toContain('String AccountId FK');

    const inferred = exportErdMermaid(demoInventory, 'inferred');
    expect(inferred).toContain('6 inferred or unknown');
    expect(inferred).toContain('(inferred)');
    // Inferred demo edges carry no cardinality, so they use the placeholder
    // glyph pair on a dashed line.
    expect(inferred).toContain('}o..o{');
  });

  describe('cardinality spellings (Phase 2)', () => {
    function inventoryWithCardinality(
      cardinality: string | null,
      source = 'Contact_DMO__dlm',
      target = 'Account_DMO__dlm',
    ) {
      const inventory = structuredClone(demoInventory);
      inventory.relationships = [{
        ...inventory.relationships[0]!,
        id: 'cardinality-test',
        source,
        target,
        label: 'AccountId',
        targetField: 'Id',
        cardinality,
        status: undefined,
        certainty: 'confirmed',
      }];
      return inventory;
    }

    it.each([
      ['ManyToOne', 'Contact_DMO__dlm }o--|| Account_DMO__dlm : "AccountId"'],
      ['many-to-one', 'Contact_DMO__dlm }o--|| Account_DMO__dlm : "AccountId"'],
      ['OneToOne', 'Contact_DMO__dlm ||--|| Account_DMO__dlm : "AccountId"'],
      ['1:N', 'Contact_DMO__dlm ||--o{ Account_DMO__dlm : "AccountId"'],
      ['M:N', 'Contact_DMO__dlm }o--o{ Account_DMO__dlm : "AccountId"'],
    ] as const)('renders %s with the right Mermaid glyphs', (cardinality, line) => {
      expect(exportErdMermaid(inventoryWithCardinality(cardinality))).toContain(line);
    });

    it('filters exports by cardinality like the canvas does', () => {
      const inventory = inventoryWithCardinality('ManyToOne');
      expect(exportErdMermaid(inventory, 'all', 'LR', '1:1')).not.toContain('"AccountId');
      expect(exportErdMermaid(inventory, 'all', 'LR', 'N:1')).toContain('"AccountId');
      expect(exportErdMermaid(inventory, 'all', 'LR', 'none')).not.toContain('"AccountId');

      const svg = exportErdSvg(inventory, palette, 'all', '1:1');
      expect(svg).not.toContain('>AccountId<');
      expect(exportErdSvg(inventory, palette, 'all', 'N:1')).toContain('>AccountId');
    });

    it('marks a missing cardinality instead of claiming one', () => {
      const mermaid = exportErdMermaid(inventoryWithCardinality(null));
      expect(mermaid).toContain('Contact_DMO__dlm }o--o{ Account_DMO__dlm : "AccountId (cardinality not provided)"');
      expect(mermaid).toContain("Relationships marked 'cardinality not provided' use placeholder end markers.");
      // The `none` filter includes exactly the no-cardinality edges.
      expect(exportErdMermaid(inventoryWithCardinality(null), 'all', 'LR', 'none')).toContain('"AccountId');
      expect(exportErdSvg(inventoryWithCardinality(null), palette, 'all', 'none')).toContain('>AccountId');
      expect(exportErdSvg(inventoryWithCardinality(null), palette, 'all', 'N:1')).not.toContain('>AccountId');
    });

    it('marks an unrecognised cardinality with its raw value', () => {
      const mermaid = exportErdMermaid(inventoryWithCardinality('weird'));
      expect(mermaid).toContain('Contact_DMO__dlm }o--o{ Account_DMO__dlm : "AccountId (cardinality unrecognised: weird)"');
    });

    it('flips the glyph sides for the reversed pair with inverted cardinality', () => {
      // Same fact, other direction: Account 1:N Contact is Contact N:1 Account.
      const forward = exportErdMermaid(inventoryWithCardinality('1:N', 'Account_DMO__dlm', 'Contact_DMO__dlm'));
      expect(forward).toContain('Account_DMO__dlm ||--o{ Contact_DMO__dlm : "AccountId"');
      const reversed = exportErdMermaid(inventoryWithCardinality('ManyToOne', 'Contact_DMO__dlm', 'Account_DMO__dlm'));
      expect(reversed).toContain('Contact_DMO__dlm }o--|| Account_DMO__dlm : "AccountId"');
    });

    it('adds the canonical suffix to SVG edge labels only when known', () => {
      const known = buildErdLayout(inventoryWithCardinality('ManyToOne'));
      expect(known.edges[0]).toMatchObject({
        label: 'AccountId · N:1',
        cardinality: 'ManyToOne',
        cardinalityCanonical: 'N:1',
      });

      const unknown = buildErdLayout(inventoryWithCardinality(null));
      expect(unknown.edges[0]).toMatchObject({
        label: 'AccountId',
        cardinality: '',
        cardinalityCanonical: null,
      });
    });

    it('renders normalized and raw cardinality in Markdown with a direction note', () => {
      expect(exportInventoryMarkdown(inventoryWithCardinality('ManyToOne')))
        .toContain('N:1 (ManyToOne)');
      expect(exportInventoryMarkdown(inventoryWithCardinality(null)))
        .toContain('Not provided');
      expect(exportInventoryMarkdown(inventoryWithCardinality('weird')))
        .toContain('Unrecognised (raw: weird)');
      expect(exportInventoryMarkdown(inventoryWithCardinality('ManyToOne')))
        .toContain('N:1 reads source → target: many source rows per one target row.');
    });
  });
});
