// Shortcuts that work in every app, as the settings write them: "Alt+Backquote".

const MODIFIERS = [
  ['ctrlKey', 'Control', '⌃'],
  ['altKey', 'Alt', '⌥'],
  ['shiftKey', 'Shift', '⇧'],
  ['metaKey', 'Super', '⌘'],
];

/** The names that keys have in `KeyboardEvent.code`, for those with a sign of their own. */
const SIGNS = {
  Backquote: '`',
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Semicolon: ';',
  Quote: "'",
  Minus: '-',
  Equal: '=',
  Space: 'Space',
  Enter: '↩',
  Tab: '⇥',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
};
const PLAIN = /^(?:Key([A-Z])|Digit(\d)|(F\d{1,2}))$/;

const signOf = (code) => SIGNS[code] ?? PLAIN.exec(code)?.slice(1).find(Boolean);

/**
 * What was pressed, or null if it can't be a shortcut: without ⌃, ⌥ or ⌘ it would take a
 * letter away from every app. Function keys are free.
 */
export function shortcutOf(event) {
  if (!signOf(event.code)) return null;
  const held = MODIFIERS.filter(([flag]) => event[flag]).map(([, name]) => name);
  const isEnough = held.some((name) => name !== 'Shift') || /^F\d/.test(event.code);
  return isEnough ? [...held, event.code].join('+') : null;
}

/** The way menus write it, such as "⌥`". */
export function describeShortcut(shortcut) {
  const held = shortcut.split('+');
  const code = held.pop();
  const signs = MODIFIERS.filter(([, name]) => held.includes(name)).map(([, , sign]) => sign);
  return signs.join('') + (signOf(code) ?? code);
}
