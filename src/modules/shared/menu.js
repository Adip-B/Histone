// A menu that opens where something was right-clicked.

/** There is only ever one. */
let closeOpen = null;

export const closeMenu = () => closeOpen?.();

/**
 * Opens at the pointer of `event`, in place of the web view's own menu.
 *
 *   items    { label, keys?, isDanger?, run }, or null for a line between them
 *   onClose  for when nothing was chosen
 */
export function openMenu(event, { label, items, onClose }) {
  event.preventDefault();
  closeMenu();

  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.role = 'menu';
  menu.ariaLabel = label;
  menu.tabIndex = -1;
  menu.append(...items.map((item) => (item ? button(item) : document.createElement('hr'))));

  const listeners = new AbortController();
  const close = () => {
    listeners.abort();
    menu.remove();
    closeOpen = null;
  };

  function button({ label: text, keys = '', isDanger = false, run }) {
    const made = document.createElement('button');
    made.type = 'button';
    made.role = 'menuitem';
    made.classList.toggle('is-danger', isDanger);
    const [name, shortcut] = [document.createElement('span'), document.createElement('kbd')];
    name.textContent = text;
    shortcut.textContent = keys;
    made.append(name, shortcut);
    made.addEventListener('click', () => {
      close();
      run();
    });
    // One highlight, whether it is the pointer or the arrow keys that move it.
    made.addEventListener('pointerenter', () => made.focus());
    return made;
  }

  menu.addEventListener('keydown', (key) => {
    if (key.metaKey) return;
    const buttons = [...menu.querySelectorAll('button')];
    const at = buttons.indexOf(document.activeElement);
    if (key.key === 'ArrowDown') buttons[(at + 1) % buttons.length].focus();
    else if (key.key === 'ArrowUp') buttons.at(at < 0 ? -1 : at - 1).focus();
    else if (key.key === 'Escape') {
      close();
      onClose?.();
    } else return;
    key.preventDefault();
  });

  const { signal } = listeners;
  const outside = ({ target }) => menu.contains(target) || close();
  document.addEventListener('pointerdown', outside, { capture: true, signal });
  window.addEventListener('blur', close, { signal });
  window.addEventListener('resize', close, { signal });

  document.body.append(menu);
  const { offsetWidth: width, offsetHeight: height } = menu;
  menu.style.left = `${Math.max(4, Math.min(event.clientX, innerWidth - width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(event.clientY, innerHeight - height - 4))}px`;
  menu.focus();
  closeOpen = close;
}
