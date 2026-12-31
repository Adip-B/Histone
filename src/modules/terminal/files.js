// Names of files in a text, such as "src/main.js:42:7" in an error.

/** A folder may have a name like "[id]" or "(shop)", as in Next.js. */
const FOLDER = String.raw`(?:[\w.@+\[\]-]|\([\w.-]+\))+\/`;
const NAME = String.raw`(?:file:\/\/)?(?:~\/|\.{0,2}\/)?(?:${FOLDER})*[\w.@+\[\]-]*\.[a-z]\w{0,9}`;
const FORMS = [
  // Python's own way, also with spaces in the name.
  /File "([^"<>]+)", line (\d+)/g,
  // main.js, main.js:42, main.js:42:7 and main.ts(42,7)
  new RegExp(String.raw`(?<![\w/.~@:-])(${NAME})(?::(\d+)(?::(\d+))?|\((\d+),(\d+)\))?`, 'gi'),
];

/**
 * Where they are in the text, and which place in the file they mean: { index, length,
 * name, line, column }, with 0 for what isn't said. Whether there is such a file has to
 * be looked up. A name alone could be anything, so it needs a line or a folder.
 */
export function filesIn(text) {
  const files = [];
  const isTaken = (from, to) => files.some(({ index, length }) => from < index + length && index < to);
  for (const form of FORMS) {
    for (const match of text.matchAll(form)) {
      const { index } = match;
      const { length } = match[0];
      const line = Number(match[2] ?? match[4] ?? 0);
      const column = Number(match[3] ?? match[5] ?? 0);
      const name = match[1].replace(/^file:\/\//i, '');
      if ((!line && !name.includes('/')) || isTaken(index, index + length)) continue;
      files.push({ index, length, name, line, column });
    }
  }
  return files.sort((a, b) => a.index - b.index);
}
