// The same command once more.

/** `cd some/folder &&`, with or without quotes, but without anything the shell fills in. */
const STEP = /^\s*cd\s+(?:--\s+)?(?:'([^']+)'|"([^"$`\\]+)"|([^\s'"$`\\;&|<>(){}*?[\]~#!]+))\s*(?:&&|;)\s*(?=\S)/;

/**
 * What to enter in `folder` to run `command` again. After `cd web && npm run dev`, the
 * shell is in "web" already, and a second `cd web` would fail.
 */
export function againIn(folder, command) {
  let rest = command;
  let way = '';
  for (let step; (step = STEP.exec(rest)); rest = rest.slice(step[0].length)) {
    const part = step.slice(1).find(Boolean);
    way = part.startsWith('/') ? part : `${way}/${part}`;
  }
  const parts = way.split('/').filter((part) => part && part !== '.');
  // Where ".." has led from, nobody knows any more.
  if (!parts.length || parts.includes('..')) return command;
  return `${folder}/`.endsWith(`/${parts.join('/')}/`) ? rest : command;
}
