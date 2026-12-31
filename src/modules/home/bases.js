// What DNA and RNA have in common, measured in units of the DNA's radius, a nanometer.

import { TURN } from './space.js';

export const RISE = 0.34; // From one base to the next
export const TWIST = TURN / (10.5 * RISE);
export const GROOVE = 2.5; // The angle between the strands, which isn't half a turn

export const PURINE = 0.95; // A and G are longer than C, T and U
export const PYRIMIDINE = 0.7;
export const lengthOf = (base) => (base === 'A' || base === 'G' ? PURINE : PYRIMIDINE);

/** Two bonds between A and T, three between C and G. */
export const bondOf = (base) => (base === 'C' || base === 'G' ? '≡' : '=');
