// Ending processes, for every module that offers it: a click asks a process to
// end (SIGTERM), a click with ⌥ held forces it to (SIGKILL). Both ask first.

import { confirm } from './confirm.js';
import { ICONS } from './icons.js';

const { invoke } = window.__TAURI__.core;

/** How long a process gets to end by itself before force is suggested. */
const PATIENCE_MS = 4000;
const NOTE_MS = 6000;

export const KILL_BUTTON = `<button class="terminal-button kill" type="button">${ICONS.close}</button>`;

/**
 * command: the Rust command, which takes `pid` and `force`
 * view: gets the class `is-forcing` while ⌥ is held
 * note: the element for messages
 * redraw() runs when labels or states have changed
 */
export function createKiller({ command, view, note, redraw }) {
  const ending = new Map(); // Process ID -> its name, and when it was asked
  let asked = null; // { pid, name, cancel }, while "Are you sure?" is open
  let forcing = false;
  let noteTimer = null;

  function setForcing(on) {
    if (forcing === on) return;
    forcing = on;
    view.classList.toggle('is-forcing', on);
    redraw();
  }

  const onAlt = (event) => {
    if (event.key === 'Alt') setForcing(event.type === 'keydown');
  };
  // The key can be let go while another app is in front.
  const onBlur = () => setForcing(false);

  /** Follows ⌥ from here on. */
  function start() {
    window.addEventListener('keydown', onAlt, true);
    window.addEventListener('keyup', onAlt, true);
    window.addEventListener('blur', onBlur);
  }

  function stop() {
    window.removeEventListener('keydown', onAlt, true);
    window.removeEventListener('keyup', onAlt, true);
    window.removeEventListener('blur', onBlur);
    setForcing(false);
    asked?.cancel();
  }

  /** `name` is what a screen reader should call the process. */
  function label(button, name) {
    const text = `${forcing ? 'Force kill' : 'Stop'} ${name}`;
    if (button.ariaLabel === text) return;
    button.ariaLabel = text;
    button.title = forcing ? 'Force Kill (SIGKILL)' : 'Stop (SIGTERM). Hold ⌥ to force';
  }

  /**
   * Makes sure first. `where` is what else tells the process apart, such as its port.
   * True if it could be asked to end, which may still take it a while.
   */
  async function end(pid, name, force, where = '') {
    if (asked) return false;
    const process = `Process ${pid}${where && ` ${where}`}`;
    const { answer, cancel } = confirm({
      title: `${force ? 'Force kill' : 'Stop'} ${name}?`,
      text: force
        ? `${process} ends at once (SIGKILL). Anything it hasn't saved is lost.`
        : `${process} is asked to quit (SIGTERM). It may still save its work first.`,
      action: force ? 'Force Kill' : 'Stop',
    });
    asked = { pid, name, cancel };
    const isSure = await answer;
    asked = null;
    if (!isSure) return false;

    note.hidden = true;
    try {
      await invoke(command, { pid, force });
    } catch (error) {
      say(error);
      return false;
    }
    ending.set(pid, { name, since: Date.now() });
    redraw();
    return true;
  }

  /** Call with fresh data, so that it notices who has ended and who refuses. */
  function check(isRunning) {
    // Its number could soon belong to another process.
    if (asked && !isRunning(asked.pid)) {
      say(`${asked.name} has already ended.`);
      asked.cancel();
    }
    for (const [pid, { name, since }] of ending) {
      const runs = isRunning(pid);
      if (runs && Date.now() - since < PATIENCE_MS) continue;
      ending.delete(pid);
      if (runs) say(`${name} is still running. Hold ⌥ and click to force it.`);
    }
  }

  function say(message) {
    note.textContent = String(message);
    note.hidden = false;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => {
      note.hidden = true;
    }, NOTE_MS);
  }

  return {
    start,
    stop,
    label,
    end,
    check,
    say,
    isEnding: (pid) => ending.has(pid),
    pids: () => [...ending.keys(), ...(asked ? [asked.pid] : [])],
  };
}
