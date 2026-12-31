import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GENE, PAIRS, PROTEIN, ROUND, START, toRna } from '../src/modules/home/gene.js';

/** The genetic code: what each word of RNA means, with its letters in the order UCAG. */
const CODE = 'FFLLSSSSYY**CC*WLLLLPPPPHHQQRRRRIIIMTTTTNNKKSSRRVVVVAAAADDEEGGGG';
const read = (word) => CODE[[...word].reduce((sum, base) => sum * 4 + 'UCAG'.indexOf(base), 0)];

test('the RNA on the Home page says histone H4', () => {
  const rna = [...ROUND.slice(START)].map(toRna).join('');
  assert.equal(rna.length, GENE.length);
  assert.equal(rna.match(/.{3}/g).map(read).join(''), `${PROTEIN}*`);
  assert.equal(PROTEIN.length, 103); // As in humans, with the first one that is cut off later
});

test('every base has its partner', () => {
  for (const base of new Set(ROUND)) assert.equal(PAIRS[PAIRS[base]], base);
});
