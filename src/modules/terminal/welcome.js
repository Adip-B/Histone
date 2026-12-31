// What an untouched terminal shows below its prompt: the app's logo and the
// shortcuts. It leaves with the first key or as soon as output needs the room.

import { createSpool } from '../shared/spool.js';

const SHORTCUTS = [
  ['⌘T', 'New tab'],
  ['⌘W', 'Close tab'],
  ['⌘1-9', 'Go to tab'],
  ['⇧⌘R', 'Rename tab'],
  ['⇧⌘G', 'Group tab'],
  ['⌘K', 'Clear'],
  ['⇧⌘H', 'History'],
];

export function createWelcome(container) {
  let element = null;
  let spool = null;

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
    spool = createSpool({ width: 184, columns: 46 });
    element.prepend(spool.element);
    container.append(element);
    spool.draw();
    spool.spin(1.6);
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
    spool = null;
  }

  return { show, setHeading, dismiss, repaint: () => spool?.repaint() };
}
