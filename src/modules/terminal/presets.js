// `.histone.json`, the servers of a project: what the Terminal needs to know about it.
// presets.rs reads and writes the file.

/** The folder that all of these are in, or one of them if it holds the others. */
export function commonFolder(folders) {
  const [first = '', ...others] = folders.map((folder) => folder.split('/'));
  if (!first) return '';
  let shared = first.length;
  for (const other of others) {
    let same = 0;
    while (same < shared && first[same] === other[same]) same += 1;
    shared = same;
  }
  return first.slice(0, shared).join('/');
}

/** The way from `base` to a folder in it. */
export function wayTo(folder, base) {
  return folder === base ? '' : folder.slice(base.length + 1);
}

/** What starting it would do, for the user to agree to. */
export function describePreset({ folder: base, tabs }) {
  const lines = tabs.flatMap(({ name, panes }) =>
    panes.map(({ folder, command }) => {
      const place = folder.startsWith(base) ? wayTo(folder, base) || 'its folder' : folder;
      return `${name || place}: ${command || 'only a shell'}${name && place !== name ? `  (in ${place})` : ''}`;
    }),
  );
  return lines.join('\n');
}

/**
 * What `presets_write` takes, for tabs as { name, panes: [{ folder, command }] }. Gives
 * nothing if they have no folder in common.
 */
export function presetFor(tabs) {
  const base = commonFolder(tabs.flatMap(({ panes }) => panes.map(({ folder }) => folder)));
  if (!base) return null;
  return {
    folder: base,
    tabs: tabs.map(({ name, panes }) => {
      const [first, ...split] = panes.map(({ folder, command }) => ({ folder: wayTo(folder, base), command }));
      return { name, ...first, split };
    }),
  };
}
