// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { explainTransform } from '@dcat/core';
import { demoRichTransformDetail, demoStreamingTransformDetail } from '@dcat/test-fixtures';
import { TransformExplainer } from './TransformExplainer.tsx';

const downloads = vi.hoisted(() => ({ downloadTextFile: vi.fn() }));
vi.mock('@dcat/exporters', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@dcat/exporters')>()),
  downloadTextFile: downloads.downloadTextFile,
}));

const explanation = explainTransform(demoRichTransformDetail);

afterEach(() => {
  cleanup();
  downloads.downloadTextFile.mockClear();
});

describe('TransformExplainer', () => {
  it('reads each step as a plain-language sentence', () => {
    render(<TransformExplainer explanation={explanation} title="Enrich Order Items" />);
    const steps = screen.getByRole('region', { name: 'Step-by-step explanation' });
    expect(within(steps).getByText(/Keep only rows where Status__c is 'Completed' and \(TotalAmount__c is at least 100/)).toBeInTheDocument();
    expect(within(steps).getByText(/Keep every row from "Attach order" and add the matching Product_DLO__dll data/)).toBeInTheDocument();
    expect(within(steps).getByText('Add calculated fields: Line Total, Order Tier, Loaded At.')).toBeInTheDocument();
  });

  it('shows the decoded formula behind each calculated field in the settings', () => {
    render(<TransformExplainer explanation={explanation} title="Enrich Order Items" />);
    const steps = screen.getByRole('region', { name: 'Step-by-step explanation' });
    expect(within(steps).getAllByText(/case when "ORD.TotalAmount__c" >= 1000/).length).toBeGreaterThan(0);
  });

  it('lists the filters, joins, and summaries that shape the selected output', () => {
    render(<TransformExplainer explanation={explanation} title="Enrich Order Items" />);
    fireEvent.change(screen.getByLabelText('Output'), { target: { value: '1' } });
    const shaping = screen.getByRole('list', { name: 'What shapes Product_DMO__dlm' });
    expect(within(shaping).getByText(/Keep only rows where Status__c/)).toBeInTheDocument();
    expect(within(shaping).getByText(/Group rows by ProductId__c/)).toBeInTheDocument();
  });

  it('shows where each output field comes from, with confidence', () => {
    render(<TransformExplainer explanation={explanation} title="Enrich Order Items" />);
    const table = screen.getByRole('table', { name: 'Fields written to OrderItem_DMO__dlm' });
    const row = within(table).getByText('ProductName__c').closest('tr')!;
    expect(within(row).getByText(/Product_DLO__dll\.ProductName__c/)).toBeInTheDocument();
    expect(within(row).getByText('Exact')).toBeInTheDocument();
    const total = within(table).getByText('LineTotal__c').closest('tr')!;
    expect(within(total).getByText('Calculated')).toBeInTheDocument();
    expect(within(total).getByText('Derived')).toBeInTheDocument();
  });

  it('searches output fields', () => {
    render(<TransformExplainer explanation={explanation} title="Enrich Order Items" />);
    fireEvent.change(screen.getByLabelText('Search output fields'), { target: { value: 'tier' } });
    const table = screen.getByRole('table', { name: 'Fields written to OrderItem_DMO__dlm' });
    expect(within(table).getByText('OrderTier__c')).toBeInTheDocument();
    expect(within(table).queryByText('ProductName__c')).not.toBeInTheDocument();
  });

  it('narrows steps by type and by search', () => {
    render(<TransformExplainer explanation={explanation} title="Enrich Order Items" />);
    const steps = screen.getByRole('region', { name: 'Step-by-step explanation' });
    fireEvent.click(within(steps).getByRole('button', { name: 'Filter' }));
    expect(within(steps).getAllByRole('listitem')).toHaveLength(1);
    fireEvent.click(within(steps).getByRole('button', { name: 'All' }));
    fireEvent.change(within(steps).getByLabelText('Search steps'), { target: { value: 'archive' } });
    expect(within(steps).getAllByRole('listitem').length).toBeGreaterThan(0);
    expect(within(steps).queryByText(/Add calculated fields/)).not.toBeInTheDocument();
  });

  it('exports the output fields and a Markdown write-up locally', () => {
    render(<TransformExplainer explanation={explanation} title="Enrich Order Items" />);
    fireEvent.click(screen.getByRole('button', { name: 'Export fields (CSV)' }));
    expect(downloads.downloadTextFile).toHaveBeenLastCalledWith(
      expect.stringMatching(/\.csv$/),
      expect.stringContaining('Output object,Output field,Built from,How,Expression,Confidence'),
      'text/csv',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Export write-up (Markdown)' }));
    expect(downloads.downloadTextFile).toHaveBeenLastCalledWith(
      expect.stringMatching(/\.md$/),
      expect.stringContaining('# How Enrich Order Items works'),
      'text/markdown',
    );
  });

  it('explains honestly when Salesforce hides the steps', () => {
    render(<TransformExplainer explanation={explainTransform(demoStreamingTransformDetail)} title="Stream" />);
    expect(screen.getByText('No step-by-step detail')).toBeInTheDocument();
    expect(screen.getByText(/does not expose the steps/)).toBeInTheDocument();
  });

  it('says so when no explanation was returned, and while loading', () => {
    const { rerender } = render(<TransformExplainer explanation={null} title="X" />);
    expect(screen.getByText(/cannot explain how it works/)).toBeInTheDocument();
    rerender(<TransformExplainer explanation={null} title="X" loading />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading the transform definition');
  });

  it('flags steps it cannot translate', () => {
    const odd = explainTransform({
      definitions: [{
        nodes: {
          A: { action: 'load', sources: [], parameters: { dataset: { name: 'X__dll' }, fields: ['f'] } },
          B: { action: 'futureMagic', sources: ['A'], parameters: {} },
        },
      }],
    });
    render(<TransformExplainer explanation={odd} title="Odd" />);
    expect(screen.getByText('Not translated')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('1 step is of a kind DCAT does not translate yet');
  });
});
