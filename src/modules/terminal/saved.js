// Tabs as they are saved: { title, group, stacked, shares, split, ...the first shell },
// with a list of the other shells in `split`.

/** The shells of a saved tab. */
export const panesOf = ({ split = [], ...first }) => [first, ...split];

/**
 * The same tab with only those of its shells that still run, or null if none do. The page
 * may have started over, and `running` has the numbers of what went on. Takes them out.
 */
export function stillRunning(tab, running) {
  const [first, ...split] = panesOf(tab).filter(({ session }) => running.delete(session));
  return first ? { ...tab, ...first, split } : null;
}

/** For new shells. The numbers of the old ones mean nothing to an app that was reopened. */
export function asNew(tab) {
  const [first, ...split] = panesOf(tab).map((pane) => ({ ...pane, session: null }));
  return { ...first, split };
}
