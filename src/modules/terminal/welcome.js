// What an untouched terminal shows below its prompt: the app's logo and the
// shortcuts. It leaves with the first key or as soon as output needs the room.

import { createLogo } from '../shared/logo.js';

const SHORTCUTS = [
  ['⌘T', 'New tab'],
  ['⌘W', 'Close tab'],
  ['⌘D', 'Split'],
  ['⌘1-9', 'Go to tab'],
  ['⇧⌘R', 'Rename tab'],
  ['⇧⌘G', 'Group tab'],
  ['⌘R', 'Run last command again'],
  ['⌘F', 'Find, filter logs'],
  ['⌘K', 'Clear'],
  ['⌃R', 'Search history'],
];

export function createWelcome(container) {
  let element = null;
  let logo = null;

  /** `heading` says why it is here, if a new terminal isn't the reason. */
  function show(heading = '') {
    dismiss();
    element = document.createElement('div');
    element.className = 'welcome';
    element.innerHTML = '<h3></h3><dl></dl>';
    setHeading(heading);
    element.querySelector('dl').append(
      ...SHORTCUTS.flatMap(([keys, action]) => {
        const term = document.createElement('dt');
        term.textContent = keys;
        const description = document.createElement('dd');
        description.textContent = action;
        return [term, description];
      }),
    );
    logo = createLogo({ size: 152, columns: 40 });
    element.prepend(logo.element);
    container.append(element);
    logo.draw();
    logo.run();
  }

  function setHeading(heading) {
    const title = element?.querySelector('h3');
    if (!title) return;
    title.textContent = heading;
    title.hidden = !heading;
  }

  function dismiss() {
    element?.remove();
    element = null;
    logo = null;
  }

  return { show, setHeading, dismiss, repaint: () => logo?.repaint() };
}
