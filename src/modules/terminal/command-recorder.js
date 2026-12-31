// Works out which commands the user enters, from the keys they press.
//
// Plain typing is simply collected. After Tab, the arrow keys and other keys
// that let the shell change the line, only the screen shows what the line has
// become, so it is read from there.

// A paste, an escape sequence, or a single character.
const TOKENS =
  /\x1b\[200~([\s\S]*?)\x1b\[201~|\x1b(?:\[[0-?]*[ -/]*[@-~]|O[\s\S]|[\s\S])?|[\s\S]/gu;

// What xterm.js itself answers to a program's questions, and focus reports.
const REPLY = /^\x1b(?:\[[?>]?[\d;]*[cnR]|\[[IO]|[\]P][\s\S]*)$/;

const CTRL_C = '\x03';
const CTRL_E = '\x05';
const CTRL_G = '\x07';
const CTRL_L = '\x0c';
const CTRL_U = '\x15';
const BACKSPACE = ['\x7f', '\b'];
const ENTER = ['\r', '\n'];

/**
 * `screen` remembers where the line starts and reads it back:
 *   mark()    the line starts at the cursor
 *   forget()  that place is no longer valid
 *   read()    the line as it is on screen, or null if that can't be told
 */
export function createCommandRecorder(screen) {
  let text = '';
  let started = false;
  let edited = false; // The shell may have changed the line.
  let doubtful = false; // It began while a program was still running.

  function reset() {
    text = '';
    started = edited = doubtful = false;
  }

  return {
    get started() {
      return started;
    },

    isReply: (data) => REPLY.test(data),

    /** Keys pressed at the shell's prompt. Returns the commands they entered. */
    type(data) {
      const commands = [];
      let before = '';
      for (const [token, pasted] of data.matchAll(TOKENS)) {
        const previous = before;
        before = token;
        if (token === CTRL_C || token === CTRL_G) {
          reset();
          continue;
        }
        if (ENTER.includes(token)) {
          const command = edited ? screen.read() : text;
          if (!doubtful && isWorthKeeping(command)) commands.push(command.trimEnd());
          reset();
          continue;
        }

        if (!started) {
          started = true;
          screen.mark();
        }
        if (pasted !== undefined) text += pasted.replace(/\r\n?/g, '\n');
        else if (BACKSPACE.includes(token)) text = [...text].slice(0, -1).join('');
        else if (token === CTRL_U) {
          text = '';
          // From the end of the line, it leaves nothing in any shell.
          if (previous === CTRL_E) edited = false;
        }
        else if (token === CTRL_L) screen.forget();
        else if (token >= ' ') text += token;
        else edited = true;
      }
      return commands;
    },

    /**
     * Keys that went to a program instead. If they didn't finish a line, the
     * shell might still get them, and then the next line would be incomplete.
     * Ctrl+C, Ctrl+Z and Ctrl+\ discard what is waiting.
     */
    typeElsewhere(data) {
      reset();
      doubtful = !/[\r\n\x03\x1a\x1c]$/.test(data);
    },

    reset,
  };
}

/** Like most shells, leaves out commands that start with a space. */
function isWorthKeeping(command) {
  return Boolean(command?.trim()) && !command.startsWith(' ');
}

/** The `screen` of a real terminal. */
export function screenOf(term) {
  let marker = null;
  let column = 0;

  function forget() {
    marker?.dispose();
    marker = null;
  }

  return {
    mark() {
      forget();
      marker = term.registerMarker(0) ?? null;
      column = term.buffer.active.cursorX;
    },
    forget,
    read() {
      const buffer = term.buffer.active;
      const cursorRow = buffer.baseY + buffer.cursorY;
      if (!marker || marker.line < 0 || marker.line > cursorRow) return null;

      let text = '';
      for (let row = marker.line; row <= cursorRow; row += 1) {
        const line = buffer.getLine(row);
        const start = row === marker.line ? column : 0;
        const end = row === cursorRow ? buffer.cursorX : term.cols;
        if (row > marker.line && !line.isWrapped) text = `${text.trimEnd()}\n`;
        text += line.translateToString(false, start, end);
      }
      return text + textAfterCursor(term, cursorRow);
    },
  };
}

/**
 * The rest of the line when the cursor isn't at its end. Stops at suggestions,
 * which shells show in gray, and at the gap before a prompt on the right.
 */
function textAfterCursor(term, row) {
  const buffer = term.buffer.active;
  let text = '';
  for (let column = buffer.cursorX; !text.endsWith('  '); column += 1) {
    if (column >= term.cols) {
      row += 1;
      column = 0;
      if (!buffer.getLine(row)?.isWrapped) break;
    }
    const cell = buffer.getLine(row).getCell(column);
    // The second half of a wide character.
    if (cell.getWidth() === 0) continue;
    if (cell.isDim() || (cell.isFgPalette() && cell.getFgColor() === 8)) break;
    text += cell.getChars() || ' ';
  }
  return text.trimEnd();
}
