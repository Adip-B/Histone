// The shells of one tab, side by side or one below the other, with dividers between them
// that can be dragged.

/** So much of a shell has to stay, in pixels. */
const LEAST = { width: 150, height: 72 };
const KEY_STEP = 0.04;

/** Whether two shells would fit in the place of one. */
export function hasRoomToSplit(pane, isStacked) {
  return isStacked ? pane.offsetHeight >= 2 * LEAST.height : pane.offsetWidth >= 2 * LEAST.width;
}

/** What is saved may not fit the number of shells. */
export function tidyShares(shares, count) {
  const isGood = shares?.length === count && shares.every((share) => share > 0 && Number.isFinite(share));
  if (!isGood) return Array(count).fill(1 / count);
  const sum = shares.reduce((total, share) => total + share);
  return shares.map((share) => share / sum);
}

/** Moves the border behind the share `index` by `by`, if both sides keep at least `least`. */
export function moveBorder(shares, index, by, least) {
  const moved = [...shares];
  const both = shares[index] + shares[index + 1];
  const wanted = shares[index] + by;
  moved[index] = Math.min(Math.max(wanted, Math.min(least, both / 2)), Math.max(both - least, both / 2));
  moved[index + 1] = both - moved[index];
  return moved;
}

/** `resized` is called while a divider moves, `settled` when it has. */
export function createSplit(container, { resized, settled }) {
  const element = document.createElement('div');
  element.className = 'terminal-split';
  container.append(element);
  let panes = [];
  let shares = [];
  let isStacked = false;

  function arrange(newPanes, { isStacked: stacked, shares: wanted } = {}) {
    panes = newPanes;
    isStacked = stacked;
    shares = tidyShares(wanted, panes.length);
    element.classList.toggle('is-stacked', isStacked);
    element.classList.toggle('is-split', panes.length > 1);
    for (const divider of element.querySelectorAll('.terminal-divider')) divider.remove();
    // Moving a pane would take the focus from it, so only the dividers are new.
    panes.slice(0, -1).forEach((pane, index) => pane.after(createDivider(index)));
    apply();
  }

  function apply() {
    panes.forEach((pane, index) => {
      pane.style.flex = `${shares[index]} 1 0`;
    });
    element.querySelectorAll('.terminal-divider').forEach((divider, index) => {
      const before = shares.slice(0, index + 1).reduce((total, share) => total + share);
      divider.ariaValueNow = String(Math.round(before * 100));
    });
    resized();
  }

  const room = () => (isStacked ? element.offsetHeight : element.offsetWidth) || 1;
  const least = () => (isStacked ? LEAST.height : LEAST.width) / room();

  function createDivider(index) {
    const divider = document.createElement('div');
    divider.className = 'terminal-divider';
    divider.role = 'separator';
    divider.tabIndex = 0;
    divider.ariaLabel = 'Size of the shells';
    divider.ariaOrientation = isStacked ? 'horizontal' : 'vertical';
    divider.title = 'Drag to resize. Double-click makes both the same';

    divider.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      divider.setPointerCapture(event.pointerId);
      const at = isStacked ? event.clientY : event.clientX;
      const before = shares;
      let frame = 0;
      const move = ({ clientX, clientY }) => {
        shares = moveBorder(before, index, ((isStacked ? clientY : clientX) - at) / room(), least());
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(apply);
      };
      divider.addEventListener('pointermove', move);
      divider.addEventListener(
        'lostpointercapture',
        () => {
          divider.removeEventListener('pointermove', move);
          settled();
        },
        { once: true },
      );
    });
    divider.addEventListener('dblclick', () => {
      shares = moveBorder(shares, index, (shares[index + 1] - shares[index]) / 2, least());
      apply();
      settled();
    });
    divider.addEventListener('keydown', ({ key, metaKey, altKey }) => {
      const by = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[key];
      if (!by || metaKey || altKey) return;
      shares = moveBorder(shares, index, by * KEY_STEP, least());
      apply();
      settled();
    });
    return divider;
  }

  return {
    element,
    arrange,
    get shares() {
      return shares;
    },
    remove: () => element.remove(),
  };
}
