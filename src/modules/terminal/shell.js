// One shell and the terminal it is drawn in: what it prints, what is typed into it, which
// command runs, and what is kept of it. What that means for the view around it is up to
// the hooks that `connect` gets.

import { addBadge } from './badge.js';
import { createCommandRecorder, screenOf } from './command-recorder.js';
import { createTerminal, write } from './engine.js';
import { countRequests, ErrorMarks, LogView } from './filters.js';
import { createLinkProvider } from './links.js';
import { endOf, linesBelow, promptOf, takeSnapshot } from './snapshot.js';
import {
  BUSY_AFTER_MS,
  formatDuration,
  hasCrashed,
  isStopped,
  phaseIn,
  stateOf,
} from './status.js';

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

export const HISTORY_LIMIT = 100;

/** Said below what a program had printed when it was ended. */
const ENDED_NOTE = '\x1b[0;2m[No longer running]\x1b[0m\r\n';
/** Ctrl+E and Ctrl+U: to the end of the line, then delete all of it. */
const EMPTY_LINE = '\x05\x15';
/** Leaves the screen of a full-screen program that couldn't do it itself. */
const LEAVE_FULL_SCREEN = '\x1b[?1049l\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l';

/** Shorter commands get no badge, unless they fail. */
const BADGE_MS = 1000;
/** How a program is asked to end, and how long it gets each time. */
const STOPPING = [
  ['interrupt', 3000],
  ['end', 3000],
  ['force', 1500],
];
/** A shell without marks gets its first command after this. */
const FIRST_COMMAND_MS = 3000;

/* --------------------------------------------------------------- Routing */

let hooks = null;
const byId = new Map();

// Output can arrive before `terminal_spawn` has told us the session's ID.
let spawning = 0;
const early = [];

/**
 * Call once. Every hook gets the shell first:
 *
 *   printed(text)    there is something new on the screen
 *   rang()           the bell
 *   titled()         it has a new title
 *   resized(), scrolled()
 *   typed()          the user has pressed something
 *   entered()        something may have started or ended with it
 *   changed()        what is saved of it is different
 *   stateChanged()   a command has started, or says something else
 *   finished(last)   a command has ended, see `last`
 *   ended()          the shell itself has
 *   focused()
 *   hovers(text)     what a click with ⌘ would open, or nothing
 *   said(text)       something went wrong
 *   filtered()       other lines are left out
 */
export async function connect(newHooks) {
  hooks = newHooks;
  await Promise.all([
    listen('terminal:data', ({ payload }) => route(payload.id, 'receive')),
    listen('terminal:exit', ({ payload }) => route(payload.id, 'end')),
  ]);
}

function route(id, action) {
  const shell = byId.get(id);
  if (shell) shell[action]();
  else if (spawning) early.push([id, action]);
}

/* ----------------------------------------------------------------- Shell */

/** Until the web view says otherwise. */
let hasGpu = true;

export class Shell {
  id = null; // The backend's session, while the shell runs
  title = 'Shell'; // Set by the shell
  branch = null; // Of the folder
  ports = []; // Open ones of programs that were started in it
  owners = []; // The processes behind them
  hasAddress = false; // Something printed one since the last Enter
  isInSight = true; // As xterm assumes at first, see `fit`
  isScreenSaved = true;
  savedPrompt = null; // The one that everything above has been saved for
  view = null; // In front of it while lines are left out, see filters.js
  command = null; // The one that runs
  last = null; // The one that ended last: { text, code, duration, hasCrashed }
  ended = false;
  isClosed = false;

  #prompt = null; // Marks where the shell's prompt begins
  #waiting = null; // Marks where the shell waits for a command, behind the prompt
  #recorder;
  #fit;
  #gpu = null;
  #marks = null;
  #hides = false; // Lines about requests answered with 304
  #options;
  #isReplaying = false;
  #sighting = null;
  #cols = 0; // The size the shell was last told
  #rows = 0;
  #isResizing = false;
  #input = ''; // Typed but not sent yet
  #isSending = false;
  #hasOutput = false; // Printed but not collected yet
  #drawing = null; // Settles when all of it is on the screen
  #decoder = new TextDecoder('utf-8', { ignoreBOM: true }); // Joins cut characters
  #busyTimer = null;
  #firstCommand;
  #text;
  #session;

  /**
   * As it was saved, if it comes back: `history` has the commands for the next shell,
   * oldest first, `screen` is the file with its screen and `text` the screen itself,
   * `session` one that still runs. `command` is entered once the shell is ready.
   */
  constructor(parent, options, saved = {}) {
    const { cwd = '', history = [], screen = '', text = '', session = null, command = '' } = saved;
    this.cwd = cwd;
    this.history = history.slice(-HISTORY_LIMIT);
    this.screen = screen;
    this.#text = text;
    this.#session = session;
    this.#firstCommand = command;

    this.#options = { ...options };
    this.element = document.createElement('div');
    this.element.className = 'terminal-pane';
    parent.append(this.element);

    this.term = createTerminal(options);
    const { term } = this;
    this.connectLinks(term);
    this.#fit = new window.FitAddon.FitAddon();
    term.loadAddon(this.#fit);
    term.open(this.element);
    // One that opens in the background is measured now, while it can still be seen.
    if (this.element.offsetWidth) this.#fit.fit();
    this.#recorder = createCommandRecorder(screenOf(term));

    this.element.addEventListener('focusin', () => hooks.focused(this));
    term.onData((data) => this.send(data));
    term.onResize(() => {
      this.#syncSize();
      this.#filter();
      hooks.resized(this);
    });
    term.onRender(() => hooks.scrolled(this));
    term.onBell(() => this.#isReplaying || hooks.rang(this));
    term.onTitleChange((title) => {
      if (!title.trim()) return;
      this.title = title;
      hooks.titled(this);
    });
    term.buffer.onBufferChange(({ type }) => {
      this.#filter();
      if (type !== 'alternate' || !this.command) return;
      this.command.wasFullScreen = true;
      hooks.stateChanged(this);
    });
    term.parser.registerOscHandler(133, (mark) => this.#noticeMark(mark));
    term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (modes) => this.#noticeWaiting(modes));
  }

  /** The address or the file below the pointer, in any terminal that shows this shell. */
  connectLinks(term) {
    const open = (link) =>
      openLink(link).catch((error) => hooks.said(this, `Could not open it: ${error}`));
    const hover = (text) => hooks.hovers(this, text);
    const find = (names) => invoke('files_find', { folder: this.cwd, names });
    term.registerLinkProvider(createLinkProvider(term, { find, hover, open }));
    // For links that a program has put behind other words.
    term.options.linkHandler = {
      activate: (event, url) => event.metaKey && open({ url }),
      hover: (_, url) => hover(url),
      leave: () => hover(''),
    };
  }

  /* ------------------------------------------------------------- Lifecycle */

  /** Call when it has its place in the layout. */
  async start() {
    if (this.isClosed) return;
    this.fit();
    const { cols, rows } = this.term;
    [this.#cols, this.#rows] = [cols, rows];
    let id = this.#session;
    let recent = null;
    spawning += 1;
    try {
      if (id !== null) recent = await invoke('terminal_attach', { id }).catch(console.warn);
      if (!recent) {
        await this.#showOld();
        if (this.isClosed) return;
        id = await invoke('terminal_spawn', { cols, rows, cwd: this.cwd || null, history: this.history });
      }
    } catch (error) {
      this.#finish(`Could not start a shell: ${error}`);
      return;
    } finally {
      spawning -= 1;
    }
    if (this.isClosed) {
      invoke('terminal_kill', { id });
      if (!spawning) early.length = 0;
      return;
    }
    this.id = id;
    byId.set(id, this);
    if (recent) this.#replay(new Uint8Array(recent));
    for (const [from, action] of early.splice(0)) route(from, action);
    // Whatever happened to it in the meantime.
    this.#syncSize();
    this.send('');
    // Now that there is a folder to ask for.
    hooks.changed(this);
    if (this.#firstCommand) setTimeout(() => this.#enterFirst(), FIRST_COMMAND_MS);
  }

  /** What was on the screen before, above the prompt that the new shell prints. */
  async #showOld() {
    if (this.screen) await this.#showAgain();
    else if (this.#text) {
      await write(this.term, this.#text);
      hooks.printed(this, '');
    }
  }

  /** What it printed before the page started over. Nothing in it is news. */
  #replay(bytes) {
    this.#isReplaying = true;
    this.term.write(bytes, async () => {
      this.#isReplaying = false;
      this.#filter();
      hooks.stateChanged(this);
      hooks.printed(this, '');
      if (this.term.buffer.active.type !== 'alternate') return;
      // Full-screen programs draw everything again for a new size.
      const { cols, rows } = this.term;
      const { id } = this;
      await invoke('terminal_resize', { id, cols, rows: rows - 1 }).catch(console.error);
      await invoke('terminal_resize', { id, cols, rows }).catch(console.error);
    });
  }

  /** Ends the shell and lets go of everything. */
  close() {
    this.isClosed = true;
    if (this.id !== null) {
      byId.delete(this.id);
      invoke('terminal_kill', { id: this.id });
    }
    this.id = null;
    clearTimeout(this.#sighting);
    clearTimeout(this.#busyTimer);
    this.view?.dispose();
    this.view = null;
    this.setGpu(false);
    this.#marks?.clear();
    this.#fit.dispose();
    this.term.dispose();
    this.element.remove();
  }

  async end() {
    await this.#drawing;
    if (!this.isClosed) this.#finish('Process completed');
  }

  #finish(message) {
    byId.delete(this.id);
    this.id = null;
    this.ended = true;
    this.command = null;
    [this.ports, this.owners] = [[], []];
    // Dim text, then a hidden cursor.
    this.term.write(`\r\n\x1b[0;2m[${message}]\x1b[0m\x1b[?25l`, () => hooks.printed(this, ''));
    hooks.ended(this);
  }

  /* ---------------------------------------------------------------- Output */

  receive() {
    this.#hasOutput = true;
    this.#drawing ??= this.#draw().finally(() => {
      this.#drawing = null;
    });
  }

  /** Asking for more only after drawing lets a program wait when it prints too fast. */
  async #draw() {
    while (this.#hasOutput && this.id !== null) {
      this.#hasOutput = false;
      const bytes = await invoke('terminal_read', { id: this.id });
      const text = this.#decoder.decode(bytes, { stream: true });
      if (!text) continue;
      await write(this.term, text);
      this.#listen(text);
      this.#filter(text);
      hooks.printed(this, text);
    }
  }

  /** Resolves once everything received so far is on the screen. */
  async drawn() {
    await this.#drawing;
    await write(this.term, '');
  }

  /* ----------------------------------------------------------------- Input */

  /**
   * Sends what was typed, one call at a time: calls that overlap could arrive in a
   * different order.
   */
  async send(data) {
    // What xterm answers to questions that were answered long ago.
    if (this.ended || this.#isReplaying) return;
    // Not for the answers xterm gives to programs by itself.
    if (data && !this.#recorder.isReply(data)) hooks.typed(this);
    this.#input += data;
    if (this.#isSending) return;
    this.#isSending = true;
    while (this.#input && this.id !== null) {
      const { id } = this;
      const input = this.#input;
      this.#input = '';
      try {
        const commands = await this.#record(input);
        await invoke('terminal_write', { id, data: input });
        if (commands.length) this.#remember(commands);
        // Enter, Ctrl+C and Ctrl+D start and end programs.
        if (/[\r\x03\x04]/.test(input)) {
          this.hasAddress = false;
          hooks.entered(this);
        }
      } catch (error) {
        // The shell went away in the meantime.
        console.error(error);
      }
    }
    this.#isSending = false;
  }

  /** The commands entered by these keys, if they go to the shell itself. */
  async #record(data) {
    const recorder = this.#recorder;
    if (recorder.isReply(data)) return [];
    if (this.isFullScreen) {
      recorder.reset();
      return [];
    }
    const enters = /[\r\n]/.test(data);
    if (enters || !recorder.started) {
      if (!(await invoke('terminal_at_prompt', { id: this.id }))) {
        recorder.typeElsewhere(data);
        return [];
      }
      if (enters) await this.drawn();
    }
    return recorder.type(data);
  }

  #remember(commands) {
    for (const command of commands) {
      if (command !== this.history.at(-1)) this.history.push(command);
    }
    this.history = this.history.slice(-HISTORY_LIMIT);
    hooks.changed(this);
  }

  /** Whether the shell waits for a command. One that still starts will do so. */
  async isIdle() {
    return this.id === null || invoke('terminal_at_prompt', { id: this.id });
  }

  /** As if it had been typed, so it is also remembered like that. */
  enter(command) {
    if (this.#recorder.started) this.send(EMPTY_LINE);
    this.term.paste(command);
    this.send('\r');
  }

  /** The one for a new shell, at its first prompt. */
  #enterFirst() {
    const command = this.#firstCommand;
    this.#firstCommand = '';
    if (command && !this.isClosed && !this.ended) this.enter(command);
  }

  /* -------------------------------------------------------------- Commands */

  get isFullScreen() {
    return this.term.buffer.active.type === 'alternate';
  }

  /** What to run again: the command that runs, or else the last one. */
  get latest() {
    return this.command?.text || this.last?.text || this.history.at(-1) || '';
  }

  /** What `stateOf` and `describeState` want to know. */
  get facts() {
    const { ports, command, last, isFullScreen } = this;
    const age = command && performance.now() - command.since;
    return { ports, last, command: command && { ...command, age, isFullScreen } };
  }

  get state() {
    return stateOf(this.facts);
  }

  /**
   * Shells say with "133;A" that a prompt begins, with "133;C" that a command does, and
   * with "133;D" how it ended. terminal.zshenv has the zsh side of it.
   */
  #noticeMark(mark) {
    const [kind] = mark.split(';', 1);
    if (kind === 'C') this.#startCommand(/;cmdline_url=(.*)$/s.exec(mark)?.[1] ?? '');
    else if (kind === 'D') this.#endCommand(mark);
    else if (kind === 'A') {
      // Not every shell says how a command ended.
      this.#endCommand('');
      this.#prompt?.dispose();
      this.#prompt = this.term.registerMarker(0) ?? null;
      this.#waiting?.dispose();
      this.#waiting = null;
    }
    return true;
  }

  /** Once its prompt is there, zsh asks for pasted text to be marked (mode 2004). */
  #noticeWaiting(modes) {
    if (modes.includes(2004) && this.#prompt && !this.command) {
      this.#waiting?.dispose();
      this.#waiting = this.term.registerMarker(0) ?? null;
      if (this.#firstCommand) setTimeout(() => this.#enterFirst());
    }
    return false; // It is still for xterm to do.
  }

  #startCommand(written) {
    const { baseY, cursorY } = this.term.buffer.normal;
    const line = (this.#waiting ?? this.#prompt)?.line ?? -1;
    this.command = {
      text: decoded(written) || this.history.at(-1) || '',
      since: performance.now(),
      phase: '',
      hadPorts: false,
      wasFullScreen: false,
      wasStopped: false,
      place: line < 0 ? null : this.term.registerMarker(line - baseY - cursorY),
    };
    hooks.stateChanged(this);
    clearTimeout(this.#busyTimer);
    this.#busyTimer = setTimeout(() => hooks.stateChanged(this), BUSY_AFTER_MS + 20);
  }

  #endCommand(mark) {
    if (!this.command) return;
    const { text, since, place, hadPorts, wasFullScreen, wasStopped } = this.command;
    clearTimeout(this.#busyTimer);
    const [, code, given] = /^D;(\d+)(?:.*;duration=(\d+))?/.exec(mark) ?? [];
    const duration = given !== undefined || !this.#isReplaying ? Number(given ?? performance.now() - since) : 0;
    const ended = { text, code: Number(code ?? 0), duration, hadPorts, wasFullScreen, wasStopped };
    this.last = { ...ended, hasCrashed: hasCrashed(ended) };
    this.command = null;
    [this.ports, this.owners] = [[], []]; // Those in the background are found again.

    if (place && !wasFullScreen && (duration >= BADGE_MS || ended.code)) {
      addBadge(this.term, place, { text: describeEnd(this.last), isBad: hasFailed(this.last) });
    } else place?.dispose();
    if (!this.#isReplaying) hooks.finished(this, this.last);
  }

  /** Servers say when they build, and when that failed. */
  #listen(text) {
    if (!this.command || this.isFullScreen) return;
    const phase = phaseIn(text);
    if (!phase || phase === this.command.phase) return;
    this.command.phase = phase;
    hooks.stateChanged(this);
  }

  /** Those that a look at all of them has found in this shell. */
  setPorts(ports, owners) {
    this.ports = ports;
    this.owners = owners;
    if (this.command && ports.length) this.command.hadPorts = true;
  }

  /** Asks the program in front to end, more and more firmly. False if it is still there. */
  async stop() {
    if (this.command) this.command.wasStopped = true;
    for (const [signal, patience] of STOPPING) {
      if (this.id === null) return true;
      if (signal === 'force' && this.isFullScreen) this.term.write(LEAVE_FULL_SCREEN);
      // Nothing but the shell is left.
      if (!(await invoke('terminal_signal', { id: this.id, signal }))) return this.isIdle();
      const until = performance.now() + patience;
      while (performance.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        if (await this.isIdle()) return true;
      }
    }
    return false;
  }

  /* --------------------------------------------------------------- Keeping */

  async refreshFolder() {
    if (this.id === null) return;
    const cwd = await invoke('terminal_get_cwd', { id: this.id }).catch(() => null);
    if (cwd) this.cwd = cwd;
  }

  describe() {
    const { cwd, history, screen, id } = this;
    return { cwd, history, screen, session: id };
  }

  /** The same with what is on the screen, for a tab that may be opened again. */
  keep() {
    const { cwd, history, term, command, id } = this;
    const isOver = !this.ended && !command && linesBelow(term, this.#waiting) <= 0;
    let text = takeSnapshot(term, isOver ? promptOf(term, this.#prompt) : endOf(term));
    if (id !== null && command) text += ENDED_NOTE;
    return { cwd, history, text };
  }

  // What is on the screen is saved as well, so that it looks the same when the tab comes
  // back. Only the last prompt is left out, as the new shell prints one.

  /** Whether there is something new to save. Typing at the prompt changes nothing above. */
  hasNews() {
    if (this.isScreenSaved) return false;
    this.isScreenSaved = true; // Until something else is printed
    const isWaiting = !this.command && !linesBelow(this.term, this.#waiting);
    const prompt = isWaiting ? this.#prompt : null;
    if (prompt && prompt === this.savedPrompt) return false;
    this.savedPrompt = prompt;
    return true;
  }

  /** Writes the screen to the file `screen`, or a new one. Returns its name. */
  async store(screen) {
    const { id, term } = this;
    const isAtPrompt = id !== null && (await invoke('terminal_at_prompt', { id }));
    // It may have been closed in the meantime.
    if (this.isClosed) return '';
    // What programs in the background print comes after the prompt, so that has to stay.
    const isOver = isAtPrompt && !this.command && linesBelow(term, this.#waiting) <= 0;
    let text = takeSnapshot(term, isOver ? promptOf(term, this.#prompt) : endOf(term));
    // Nothing is started again, though the screen may look like it.
    if (id !== null && !isAtPrompt) text += ENDED_NOTE;
    return text && invoke('terminal_save_screen', { screen: screen || null, text });
  }

  async #showAgain() {
    try {
      const text = await invoke('terminal_load_screen', { screen: this.screen });
      await write(this.term, new Uint8Array(text));
    } catch (error) {
      // It is still good without it.
      console.error(error);
    }
  }

  /** False for full-screen programs, which draw their own screen and wouldn't notice. */
  clear() {
    if (this.isFullScreen) return false;
    this.term.clear();
    this.savedPrompt = null;
    this.#filter();
    return true;
  }

  /* --------------------------------------------------------------- Filters */

  setFilters({ hideNotModified, markErrors }) {
    this.#hides = hideNotModified;
    if (markErrors !== Boolean(this.#marks)) {
      this.#marks?.clear();
      this.#marks = markErrors ? new ErrorMarks(this.term) : null;
    }
    this.#filter();
  }

  /** `text` is new, or everything is if there is none. */
  #filter(text = null) {
    const isUsable = !this.isFullScreen && !this.isClosed;
    if (isUsable) this.#marks?.update(text === null ? 0 : undefined);
    // Counting takes longer than looking at what is new.
    const isCounted = text === null || (!this.view && /304/.test(text));
    const isWanted = this.#hides && isUsable;
    if (isWanted && (isCounted ? this.counts.notModified > 0 : this.view)) this.#openView();
    else if (this.view) this.#closeView();
    this.view?.markErrors(Boolean(this.#marks));
    this.view?.update();
  }

  #openView() {
    if (this.view) return;
    const view = new LogView(this.term, this.element, this.#options, () => hooks.filtered(this));
    this.view = view;
    // Not if it is in the bar that finds text, which is in the element as well.
    const hadFocus = document.activeElement === this.term.textarea;
    this.element.classList.add('is-filtered');
    this.connectLinks(view.term);
    view.term.onData((data) => this.send(data));
    view.term.onRender(() => hooks.scrolled(this));
    if (hadFocus) view.term.focus();
  }

  #closeView() {
    const hadFocus = this.view.element.contains(document.activeElement);
    this.view.dispose();
    this.view = null;
    this.element.classList.remove('is-filtered');
    if (hadFocus) this.term.focus();
    hooks.filtered(this);
  }

  get counts() {
    return countRequests(this.term);
  }

  /* -------------------------------------------------------------- Drawing */

  /** What the user sees and uses: usually the terminal itself. */
  get shown() {
    return this.view?.term ?? this.term;
  }

  /** Whether that has its text already. */
  get isDrawn() {
    return this.view?.isDrawn ?? true;
  }

  focus() {
    this.shown.focus();
  }

  /**
   * A terminal that comes back is out of sight for xterm until the next frame. A new size
   * would wait until then, but not its scroll bar, which would keep the height of the old
   * one. So `setInSight` calls this again.
   */
  fit() {
    // A detached or hidden terminal has no size to fit to.
    if (this.isInSight && this.element.offsetWidth) this.#fit.fit();
  }

  setInSight(isInSight, then) {
    clearTimeout(this.#sighting);
    if (!isInSight) {
      this.isInSight = false;
      return;
    }
    // xterm's own observer hears of it at the same time, and has to go first.
    this.#sighting = setTimeout(() => {
      this.isInSight = true;
      then();
    });
  }

  /** Tells the shell its size, one call at a time so that the last one wins. */
  async #syncSize() {
    if (this.#isResizing) return;
    this.#isResizing = true;
    while (this.id !== null && (this.#cols !== this.term.cols || this.#rows !== this.term.rows)) {
      const { cols, rows } = this.term;
      [this.#cols, this.#rows] = [cols, rows];
      await invoke('terminal_resize', { id: this.id, cols, rows }).catch(console.error);
    }
    this.#isResizing = false;
  }

  /** Gives true if anything is different now. */
  setOptions(options) {
    let isNew = false;
    Object.assign(this.#options, options);
    for (const term of [this.term, this.view?.term].filter(Boolean)) {
      for (const [name, value] of Object.entries(options)) {
        if (term.options[name] === value) continue;
        term.options[name] = value;
        isNew = true;
      }
    }
    return isNew;
  }

  /**
   * Draws with the graphics chip or without. A web view has room for a few of these only,
   * and each takes memory, so it is for shells that can be seen.
   */
  setGpu(isWanted) {
    if (Boolean(this.#gpu) === isWanted) return;
    if (!isWanted) {
      const gpu = this.#gpu;
      this.#gpu = null;
      gpu.dispose();
      return;
    }
    const Addon = window.WebglAddon?.WebglAddon;
    if (!Addon || !hasGpu || !this.element.offsetWidth) return;
    const gpu = new Addon();
    try {
      // xterm goes back to drawing without it.
      gpu.onContextLoss(() => this.setGpu(false));
      this.term.loadAddon(gpu);
      this.#gpu = gpu;
    } catch (error) {
      hasGpu = false;
      console.warn('The Terminal draws without the graphics chip:', error);
      gpu.dispose();
    }
  }

  /** What was drawn while it was being hidden has wrong letter widths. */
  refresh() {
    this.term.refresh(0, this.term.rows - 1);
  }
}

/** In the browser or in the editor that the settings name. */
export async function openLink({ url, path, line, column }) {
  if (url) await invoke('open_link', { url });
  else await invoke('file_open', { path, line, column, editor: document.documentElement.dataset.editor });
}

/** "12.3s", or "exit 1, 12.3s". */
export function describeEnd(last) {
  const { code, duration } = last;
  const time = duration ? formatDuration(duration) : '';
  return [hasFailed(last) ? `exit ${code}` : code && 'stopped', time].filter(Boolean).join(', ');
}

/** Not if the user has ended it. */
export const hasFailed = (last) => last.code !== 0 && !isStopped(last);

/** Line breaks and the like are written as in a web address. */
function decoded(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
