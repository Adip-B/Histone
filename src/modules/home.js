// Home: molecules at work, and one line for each module about what is going on there.
//
// The lines come from the modules themselves, see `glance` in main.js. Everything
// stops while nobody can see it.

import { createPicture } from './home/picture.js';
import { decode } from './shared/ascii.js';
import { greet } from './shared/greeting.js';
import { ICONS } from './shared/icons.js';

const TEMPLATE = `
  <div class="home">
    <header class="home-bar" data-tauri-drag-region="deep">
      <h2 data-ref="title"></h2>
      <button class="home-caption" data-ref="caption" type="button" title="Show the next animation" aria-label="Next animation"></button>
    </header>
    <ul class="card home-list" data-ref="list" aria-label="Modules"></ul>
  </div>
`;

/** `others` gives the modules to list, `open` shows one of them, `current` the settings. */
export function createHome({ others, open, current }) {
  let view = null; // Only while on the stage

  function mount(container) {
    container.innerHTML = TEMPLATE;
    const refs = { home: container.firstElementChild };
    for (const element of container.querySelectorAll('[data-ref]')) {
      refs[element.dataset.ref] = element;
    }

    const { userName, homePicture } = current();
    decode(refs.title, greet(userName));

    const picture = createPicture({
      kind: homePicture,
      onCaption(text) {
        refs.caption.textContent = text;
      },
    });
    refs.home.prepend(picture.element);
    refs.caption.addEventListener('click', picture.next);

    const modules = others();
    const rows = modules.map(createRow);
    refs.list.append(...rows.map(({ element }) => element));
    refs.list.hidden = !rows.length;

    const fit = () => {
      const { clientWidth: width, clientHeight: height } = refs.home;
      picture.resize(width, height, {
        above: refs.list.previousElementSibling.offsetHeight,
        below: rows.length ? height - refs.list.offsetTop : 0,
      });
    };
    const sizes = new ResizeObserver(fit);
    sizes.observe(refs.home);
    const theme = matchMedia('(prefers-color-scheme: dark)');
    theme.addEventListener('change', picture.repaint);
    document.addEventListener('visibilitychange', onVisibility);

    view = {
      picture,
      stops: [
        ...modules.map((module, index) => module.glance(rows[index].show)),
        picture.close,
        () => sizes.disconnect(),
        () => theme.removeEventListener('change', picture.repaint),
        () => document.removeEventListener('visibilitychange', onVisibility),
      ],
    };
    fit();
    picture.start();
  }

  function unmount() {
    for (const stop of view.stops) stop();
    view = null;
  }

  function onVisibility() {
    if (document.hidden) view.picture.stop();
    else view.picture.start();
  }

  /** A line that opens its module, with room for one button beside it. */
  function createRow(module) {
    const element = document.createElement('li');
    element.className = 'home-row';
    element.innerHTML = `
      <button class="home-open" type="button">
        ${module.icon}
        <span class="home-name"></span>
        <span class="home-text"></span>
        <span class="home-detail"></span>
      </button>
      <button class="terminal-button" type="button" hidden></button>
    `;
    const [main, button] = element.children;
    const [name, text, detail] = main.querySelectorAll('span');
    let action = null;
    name.textContent = module.title;
    main.addEventListener('click', () => open(module));
    button.addEventListener('click', () => {
      action.run().catch((error) => {
        detail.textContent = String(error);
      });
    });

    function show(news) {
      text.textContent = news.text;
      text.title = news.text;
      detail.textContent = news.detail ?? '';
      action = news.action || null;
      button.hidden = !action;
      // Only if it is another one, because it interrupts the pointer.
      if (!action || button.ariaLabel === action.label) return;
      button.ariaLabel = button.title = action.label;
      button.innerHTML = action.icon;
    }

    return { element, show };
  }

  return { id: 'home', title: 'Home', icon: ICONS.home, fillsStage: true, mount, unmount, render() {} };
}
