// The gene on the Home page: the protein histone H4, written as DNA.

/** Histone H4, one letter for each amino acid. Nearly the same in peas and in cows. */
export const PROTEIN =
  'MSGRGKGGKGLGKGGAKRHRKVLRDNIQGITKPAIRRLARRGGVKRISGLIYEETRGVLKVFLENVIRDAVTYTEHAKRKTVTAMDVVYALKRQGRTLYGFGG';

/**
 * Two of the words that human genes use for each amino acid, taken in turns. So this
 * is one way to write the protein; the genes in our cells use others in places.
 */
export const CODONS = {
  A: ['GCC', 'GCT'],
  D: ['GAC', 'GAT'],
  E: ['GAG', 'GAA'],
  F: ['TTC', 'TTT'],
  G: ['GGC', 'GGA'],
  H: ['CAC', 'CAT'],
  I: ['ATC', 'ATT'],
  K: ['AAG', 'AAA'],
  L: ['CTG', 'CTC'],
  M: ['ATG'],
  N: ['AAC', 'AAT'],
  P: ['CCC', 'CCT'],
  Q: ['CAG', 'CAA'],
  R: ['CGC', 'AGA'],
  S: ['AGC', 'TCT'],
  T: ['ACC', 'ACA'],
  V: ['GTG', 'GTC'],
  Y: ['TAC', 'TAT'],
};

/** Where copying starts and what it runs into at the end, as in many genes. */
const BEFORE = 'GCGCTATAAAAGGCGGCTTCAGTC';
const STOP = 'TGA';

const used = {};
export const GENE =
  [...PROTEIN]
    .map((letter) => {
      used[letter] = (used[letter] ?? -1) + 1;
      return CODONS[letter][used[letter] % CODONS[letter].length];
    })
    .join('') + STOP;

/** One round: a stretch that isn't copied, then the gene. */
export const ROUND = BEFORE + GENE;
export const START = BEFORE.length;

export const PAIRS = { A: 'T', C: 'G', G: 'C', T: 'A' };

/** What the copy says where the gene says `base`. */
export const toRna = (base) => (base === 'T' ? 'U' : base);
