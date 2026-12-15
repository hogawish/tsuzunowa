// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import test from 'node:test';

import { verifyPageLinks } from './page-links.mjs';

test('reads links and source IDs through the parent review page', () => {
  const plan = {
    pages: [
      { file: 'Child.html', title: 'Child' },
      { file: 'Top.html', title: 'Top' },
      { file: 'Unplaced.html', title: 'Unplaced' },
    ],
    links: [
      { from: 'Top.html', to: 'Unplaced.html' },
      { from: 'Unplaced.html', to: 'Child.html' },
    ],
    unresolved: [],
  };
  const hierarchy = [
    { file: 'Child.html', title: 'Child', parent: 'Unplaced.html' },
    { file: 'Top.html', title: 'Top' },
    { file: 'Unplaced.html', title: 'Unplaced', parent: '#unresolved-parents' },
    { file: '#unresolved-parents', title: 'Notion — Parent unresolved' },
  ];
  const nodes = [
    { id: 'top', parent: 'root', name: 'Top' },
    { id: 'review', parent: 'root', name: 'Notion — Parent unresolved' },
    { id: 'unplaced', parent: 'review', name: 'Unplaced' },
    { id: 'child', parent: 'unplaced', name: 'Child' },
  ];
  const references = [
    { from: 'top', to: 'unplaced' },
    { from: 'unplaced', to: 'child' },
  ];
  const result = verifyPageLinks(plan, 'root', nodes, references, hierarchy);
  assert.equal(result.mapped.get('Top.html'), 'top');
  assert.equal(result.mapped.get('Unplaced.html'), 'unplaced');
  assert.equal(result.mapped.get('Child.html'), 'child');
  assert.equal(result.summary.verified, 2);
});
