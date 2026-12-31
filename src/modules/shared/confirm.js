// "Are you sure?", for what can't be undone.

/**
 * Asks in a window of its own that blocks the rest of the app. Return and Escape
 * cancel, so nothing happens by accident. `isDanger` makes the button red. Gives back
 *
 *   answer  a promise: true for `action`, false for anything else
 *   cancel  () => void, for when the question no longer applies
 */
export function confirm({ title, text, action, isDanger = true }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'confirm';
  dialog.setAttribute('role', 'alertdialog');
  dialog.setAttribute('aria-labelledby', 'confirm-title');
  dialog.setAttribute('aria-describedby', 'confirm-text');
  dialog.innerHTML = `
    <div class="card">
      <h2 id="confirm-title"></h2>
      <p id="confirm-text"></p>
      <div class="confirm-buttons">
        <button class="text-button" type="button" autofocus>Cancel</button>
        <button class="text-button" type="button"></button>
      </div>
    </div>
  `;
  const [cancel, act] = dialog.querySelectorAll('button');
  dialog.querySelector('h2').textContent = title;
  dialog.querySelector('p').textContent = text;
  act.textContent = action;
  act.classList.toggle('is-danger', isDanger);

  const { promise: answer, resolve } = Promise.withResolvers();
  const finish = (isSure) => {
    dialog.close(); // Gives the focus back
    dialog.remove();
    resolve(isSure);
  };
  cancel.addEventListener('click', () => finish(false));
  act.addEventListener('click', () => finish(true));
  dialog.addEventListener('cancel', () => finish(false)); // Escape
  document.body.append(dialog);
  dialog.showModal();
  return { answer, cancel: () => finish(false) };
}

/** For shortcuts, which would otherwise still work behind it. */
export const isConfirming = () => Boolean(document.querySelector('.confirm'));
