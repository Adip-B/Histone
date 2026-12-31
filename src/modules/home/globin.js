// Part of the RNA of the human gene for beta-globin, which makes hemoglobin: the end of its
// first exon, the first intron and the start of the second exon. The intron is shortened to
// its ends and the place in between where the lasso is tied. It really has 130 bases.

/** The start of the second exon, then the end of the first. It is repeated on both sides. */
export const EXON = 'GCUGCUGGUGGUCUACCCUUGGACCCAGAGGUGAGGCCCUGGGCAG';
export const INTRON = 'GUUGGUAUCAAGCACUGACCCUUAG';
/** The A in the intron that the lasso is tied to. */
export const BRANCH = INTRON.indexOf('CUGAC') + 3;
