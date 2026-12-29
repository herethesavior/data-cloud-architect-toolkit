// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import type { ImpactGroup } from '@dcat/exporters';
import { ImpactMix } from './ImpactMix.tsx';

afterEach(cleanup);

const zero: Record<ImpactGroup, number> = {
  mappings: 0, transforms: 0, objects: 0, streams: 0, relationships: 0, insights: 0, audiences: 0, profiles: 0, actions: 0, gaps: 0,
};

describe('ImpactMix', () => {
  it('lists only the kinds present, in the given order, with the count as text', () => {
    render(<ImpactMix counts={{ ...zero, transforms: 4, mappings: 12 }} order={['mappings', 'transforms', 'audiences']} />);
    const items = within(screen.getByRole('list', { name: 'Items in view by kind' })).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([expect.stringMatching(/12$/), expect.stringMatching(/4$/)]);
  });

  it('renders nothing when nothing is in view', () => {
    const { container } = render(<ImpactMix counts={zero} order={['mappings']} />);
    expect(container).toBeEmptyDOMElement();
  });
});
