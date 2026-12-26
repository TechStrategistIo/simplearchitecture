import { buildModelGraph } from '@simplearchitecture/shared';
import { render, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { DetailsPanel } from '../src/viewing/explorer/DetailsPanel';
import { RelationshipDetails } from '../src/viewing/explorer/RelationshipDetails';
import { bakeryModel } from './fixtures';

// The Properties rows with the CSS the app ships. jsdom has no layout, so these check which boxes
// are grids: a row is label and value side by side, and the value's own boxes aren't split again.

const longText = Array.from({ length: 12 }, (_, index) => `Baking step ${index + 1}`).join('\n');
const graph = buildModelGraph(bakeryModel);
const noop = () => undefined;

const rowOf = (name: string): HTMLElement => {
  const row = [...document.querySelectorAll<HTMLElement>('dl.props > div')].find(
    (candidate) => candidate.querySelector(':scope > dt')?.textContent === name,
  );
  if (!row) throw new Error(`no row ${name}`);
  return row;
};

function expectSideBySide(row: HTMLElement) {
  expect(getComputedStyle(row).display).toBe('grid');
  expect(getComputedStyle(row).gridTemplateColumns).toBe('120px 1fr');
}

function expectFullWidthDescription() {
  expectSideBySide(rowOf('Description'));
  const box = screen.getByRole('region', { name: 'Description' });
  // A plain block: the text takes the value column's width, with Show more under it.
  expect(getComputedStyle(box).display).toBe('block');
  const more = within(box).getByRole('button', { name: 'Show more' });
  expect(more.previousElementSibling?.textContent).toBe(longText);
}

describe('the Properties rows of the details panel', () => {
  beforeEach(() => {
    const style = document.createElement('style');
    style.textContent = readFileSync(
      join(import.meta.dirname, '../src/styles/explorer.css'),
      'utf8',
    );
    document.head.append(style);
    onTestFinished(() => {
      style.remove();
    });
  });

  it("give an element's Description the full value column", () => {
    const shop = graph.elements.get('shop');
    if (!shop) throw new Error('shop');
    const element = { ...shop, metadata: { ...shop.metadata, description: longText } };
    render(<DetailsPanel graph={graph} element={element} link="/x" onFocusElement={noop} />);
    expectFullWidthDescription();
    expectSideBySide(rowOf('Name'));
    expectSideBySide(rowOf('Type'));
  });

  it("give a relationship's Description the full value column, and stack its Data lists", () => {
    const orders = graph.relationships.find(
      ({ metadata }) => metadata.sourceToTargetData !== undefined,
    );
    if (!orders) throw new Error('a relationship with data');
    const relationship = { ...orders, metadata: { ...orders.metadata, description: longText } };
    render(
      <MemoryRouter>
        <RelationshipDetails
          graph={graph}
          relationship={relationship}
          onBack={noop}
          onFocusElement={noop}
          focusHeading={false}
          onHeadingFocused={noop}
        />
      </MemoryRouter>,
    );
    expectFullWidthDescription();
    expectSideBySide(rowOf('Label'));
    expectSideBySide(rowOf('Data'));
    const lists = rowOf('Data').querySelectorAll('dl.is-stacked > div');
    expect(lists).toHaveLength(2);
    for (const list of lists) {
      expect(getComputedStyle(list).display).toBe('grid');
      expect(getComputedStyle(list).gridTemplateColumns).toBe('1fr');
    }
  });
});
