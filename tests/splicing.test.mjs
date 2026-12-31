import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BRANCH, EXON, INTRON } from '../src/modules/home/globin.js';

test('the intron on the Home page has what a spliceosome looks for', () => {
  assert.match(INTRON, /^GU[ACGU]+AG$/);
  assert.equal(INTRON[BRANCH], 'A'); // The lasso is tied to an A
  assert.match(EXON, /^[ACGU]+CAG$/); // What comes before the first cut
});
