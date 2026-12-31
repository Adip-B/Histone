// What a tab and a group of tabs look like in the tab bar.

import { ICONS } from '../shared/icons.js';

const NEWS = { output: ', new output', bell: ', wants attention' };

const CONTROLS = [
  ['open', 'Open in the browser'],
  ['restart', 'Restart'],
  ['stop', 'Stop'],
];

function pieces(names) {
  return Object.fromEntries(
    names.map(([part, className]) => {
      const element = document.createElement('span');
      element.className = className;
      return [part, element];
    }),
  );
}

const TAB_PIECES = ['number', 'title', 'port', 'dot', 'mark'].map((part) => [part, `terminal-tab-${part}`]);

/** actions: select, rename, menu(event), close, and those of CONTROLS. */
export function createTabLabel(actions) {
  const header = document.createElement('div');
  header.className = 'terminal-tab';
  const label = document.createElement('button');
  label.type = 'button';
  label.className = 'terminal-tab-label';
  label.role = 'tab';
  const parts = pieces(TAB_PIECES);
  label.append(...Object.values(parts));

  // Over the end of the label while the pointer is on it, so that nothing moves.
  const controls = document.createElement('div');
  controls.className = 'terminal-tab-controls';
  const buttons = {};
  for (const [name, title] of CONTROLS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'terminal-button';
    button.innerHTML = ICONS[name];
    button.title = title;
    button.addEventListener('click', actions[name]);
    buttons[name] = button;
    controls.append(button);
  }
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'terminal-button';
  close.innerHTML = ICONS.close;
  header.append(label, controls, close);

  label.addEventListener('click', actions.select);
  label.addEventListener('dblclick', actions.rename);
  header.addEventListener('contextmenu', actions.menu);
  close.addEventListener('click', actions.close);

  /**
   *   title   and `news` for the mark, which is "output", "bell" or nothing
   *   ports   open ones
   *   state   "live", "busy", "failed" or nothing, and `about`, the same in words
   *   can     the names of the controls that make sense
   */
  function draw({ title, news, ports, state, about, isEnded, can }) {
    parts.title.textContent = title;
    parts.mark.className = `terminal-tab-mark ${news && `is-${news}`}`;
    parts.dot.className = `terminal-tab-dot ${state && `is-${state}`}`;
    const listening = drawPorts(parts.port, ports);
    const facts = about ? `, ${about}` : listening;
    label.title = title + facts;
    label.ariaLabel = `${title}${facts}${isEnded ? ', ended' : (NEWS[news] ?? '')}`;
    close.ariaLabel = `Close ${title}`;
    controls.hidden = !can.length;
    for (const [name, words] of CONTROLS) {
      buttons[name].hidden = !can.includes(name);
      buttons[name].ariaLabel = `${words}: ${title}`;
    }
    if (ports.length) buttons.open.title = `Open localhost:${ports[0]} in the browser`;
  }

  return { header, label, number: parts.number, draw };
}

/** actions: toggle, menu(event). */
export function createGroupLabel(actions) {
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'terminal-group-label';
  const parts = pieces([
    ['name', 'terminal-group-name'],
    ['count', 'terminal-group-count'],
    ['port', 'terminal-tab-port'],
    ['dot', 'terminal-tab-dot'],
    ['mark', 'terminal-tab-mark'],
  ]);
  chip.innerHTML = ICONS.down;
  chip.append(...Object.values(parts));
  const header = document.createElement('div');
  header.className = 'terminal-group';
  header.append(chip);
  chip.addEventListener('click', actions.toggle);
  chip.addEventListener('contextmenu', actions.menu);

  /** `news`, `ports` and `state` are those of the tabs that can't be seen. */
  function draw({ name, count, isCollapsed, news, ports, state }) {
    parts.name.textContent = name;
    parts.count.textContent = count;
    parts.count.hidden = !isCollapsed;
    parts.mark.className = `terminal-tab-mark ${news && `is-${news}`}`;
    parts.dot.className = `terminal-tab-dot ${state && `is-${state}`}`;
    const listening = drawPorts(parts.port, ports);
    const failed = state === 'failed' ? ', something failed' : '';
    chip.ariaExpanded = String(!isCollapsed);
    chip.title = `${isCollapsed ? 'Expand' : 'Collapse'} ${name}`;
    chip.ariaLabel = `${name}, ${count} ${count === 1 ? 'tab' : 'tabs'}${listening}${failed}${NEWS[news] ?? ''}`;
  }

  return { header, chip, draw };
}

/** Fills the tag with the first port. Gives back all of them, in words. */
function drawPorts(tag, ports) {
  tag.textContent = ports.length > 1 ? `:${ports[0]} +${ports.length - 1}` : portsText(ports);
  tag.hidden = !ports.length;
  if (!ports.length) return '';
  return `, open ${ports.length === 1 ? 'port' : 'ports'} ${ports.join(', ')}`;
}

export function portsText(ports) {
  return ports.map((port) => `:${port}`).join(', ');
}

/**
 * Puts a text field in the place of `label`. `keep` gets the new name, if there is one,
 * and `done` is called when the keyboard has put an end to it.
 */
export function editName(label, { title, name, keep, done }) {
  if (label.hidden) return;
  const field = document.createElement('input');
  field.className = 'terminal-rename';
  field.ariaLabel = title;
  field.maxLength = 60;
  field.spellcheck = false;
  field.value = name;

  let isOver = false;
  const stop = (isWanted) => {
    if (isOver) return;
    isOver = true;
    field.remove();
    label.hidden = false;
    if (isWanted && field.value !== name) keep(field.value.trim());
  };
  field.addEventListener('blur', () => {
    // Still the active element when it is only the window that lost focus.
    if (document.activeElement !== field) stop(true);
  });
  field.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    event.preventDefault();
    stop(event.key === 'Enter');
    done();
  });
  label.hidden = true;
  label.before(field);
  field.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  field.focus();
  field.select();
}
