# Histone

A macOS utility hub. It opens on a Home page; its modules are Now Playing, Terminal, System and Network Probe.

Built with Tauri 2 and Rust. The interface is plain HTML, CSS and JavaScript with no build step.

## Run it

```bash
cd src-tauri && cargo tauri dev
```

To build an app you can keep:

```bash
cd src-tauri && cargo tauri build --bundles app
```

Now Playing needs a small helper. Without it, the module shows this hint and picks the helper up once it is installed:

```bash
brew install media-control
```

## Home

One line for each module: what is playing, with a button to pause it, the open tabs and their ports, processor and memory, and what the last network check found. Click a line to open the module.

The background is drawn with characters. Click its caption at the top right for the next one; Histone remembers which one you had.

- **Transcription:** DNA runs through an RNA polymerase, which opens it and builds RNA along one of its strands. The gene spells histone H4, and every base has its real partner.
- **DNA helix:** turning slowly, with its phosphates, A and T in one color and C and G in the other.
- **Enzyme:** sucrase closes around table sugar and cuts it into glucose and fructose with a molecule of water. C, O and H are the real atoms, without most of the hydrogen.
- **Spliceosome:** U1 to U6 pull the first intron of the beta-globin gene into a loop, cut it out as a lasso and join the exons. The intron is shortened.

It is redrawn 20 times a second, and stops on other pages and while the window is hidden. With Reduce Motion switched on in macOS, it is a still picture. Each scene is a file in `src/modules/home/`; `picture.js` says what a scene needs, `stage.js` draws it as characters, and `printer.js` has the graphics chip put them on the screen.

Another first page can be chosen in Settings, under Open at launch.

## Now Playing

The app that has been playing the longest gets the main player. The others are listed below it: first those that are playing, in the order they started, then paused ones, the latest first. When the main player pauses, the next one moves up.

macOS only announces the app that played last. Histone asks about the others every two seconds, but only about those that play or can be seen, and once at launch about the common players and browsers that are open. Paused apps leave the list after 15 minutes, except the one the play key would start. After two minutes of pause, Histone lets go of the cover and asks for it again when it is needed.

- **Jump to** takes a time such as 1:30, 90 or 1:02:03. -15 and +15 step through the song.
- **Lyrics** come from [lrclib.net](https://lrclib.net), a free collection that needs no account. It is only asked while the lyrics are open, and learns the title, artist, album and length of the song. If the words are timed, they follow the music and a click on a line jumps there. Many videos and lesser-known songs have none.
- **The speaker menu** changes where the sound of the whole Mac goes, as in Control Center. AirPlay speakers appear in it once macOS is connected to them.
- **The app's name** opens that app. **The cover** switches between picture and ASCII.

Buttons reach the app that played last, and Music and Spotify at any time. The first time Histone controls one of those two in the background, macOS asks for permission. For any other app in the background the buttons are switched off, because macOS would pass the click to a different app.

## Terminal

| Keys | Action |
| --- | --- |
| ⌘T, ⌘W | New tab, close tab |
| ⌘1 to ⌘9, ⇧⌘[ and ⇧⌘] | Switch tabs |
| ⌘R | Run the last command of the tab again |
| ⌘F | Find; ↩ goes up to earlier places, ⇧↩ down |
| ⌘K | Clear |
| ⇧⌘T | Open the tab again that was closed last |
| ⌘+, ⌘- and ⌘0 | Larger, smaller and normal text |
| ⌘-click a web address | Open it in the browser |
| ⇧⌘R, or double-click a tab | Rename it; an empty name gives the title back to the shell |
| ⇧⌘G | Put the tab in a new group |
| Right-click a tab or a group | Everything else you can do with it |

⌘R replaces what is on the line, and does nothing while something runs. It takes the last command from the history of the tab, so it also starts a server again after Histone was restarted. Right-click a group to do that in all of its tabs; Histone shows the commands first.

A tab that is opened again has its name, folder, commands and what was on its screen, but a new shell. The last ten are kept until Histone quits.

Each tab keeps its last 2,000 lines. The first shell starts when the Terminal is opened, not when Histone is.

A group has a name, and its tabs sit side by side. Click the name to collapse the group; the tab in front stays visible. Closing a group asks first if something still runs in it.

A tab shows the TCP port of a server that runs in it, such as `:3000`. A collapsed group shows the ports of the tabs it hides.

Closing the window only hides Histone, so shells keep running. Quitting ends them. Before it quits, Histone saves what is on the screens of the tabs. If something still runs in one, it asks first, but not when you log out or turn off the Mac. macOS puts the question whether to quit to the app's delegate, which Tauri leaves unanswered, so `src-tauri/src/quit.rs` adds the answer.

### Ports

The Ports button opens a list of the ports that programs on this Mac have open, next to the terminals. Click one to see its details and what it writes to the macOS log. That log rarely contains what a server prints; for a server started in Histone, Jump to Tab leads there.

The list is updated every 2.5 seconds while it is open and visible. While it is closed, the number on the button and the ports on the tabs are updated when you open the Terminal, come back to the window, start or end something in a tab, or when a tab prints a local address. The log shows the latest 400 lines.

✕ asks the program to stop (SIGTERM). With ⌥ held, it is forced to (SIGKILL). Histone makes sure first; Return and Escape cancel.

Without administrator rights, macOS only lists programs that run under your own account.

### What is saved

Everything is in `~/Library/Application Support/com.local.histone/`, in files that only you can read. `terminal_state.json` has:

- `last_session`: the open tabs, saved shortly after each change.
- `arrangements`: the sets saved under Workspaces.
- `auto_restore`: whether the last session comes back on launch. On by default.

Each tab is stored with its name, group, folder and latest 100 commands. What it showed is in a file of its own in the `screens` folder next to it, with colors and up to 2,000 lines above the window, so a tab that comes back looks as you left it. It is saved as soon as a tab goes quiet, and every 5 seconds while something keeps printing. ⌘K clears the saved screen too, and without auto-restore only workspaces keep theirs.

Programs aren't started again. The tab says `[No longer running]` below what they printed, and ↑ brings back the command. Full-screen programs like vim leave what was there before them.

A tab that comes back also gives its commands to its shell, so ↑ finds them before those of other tabs. That works in zsh, the shell of macOS. zsh doesn't write them to `~/.zsh_history` again. How it is done is in `src-tauri/src/modules/terminal.zshenv`.

A workspace keeps what its tabs had when you saved it. To add newer commands, save it again under the same name.

Some things are left out of the history on purpose: input to running programs, `ssh` sessions and password prompts, and commands that start with a space. The saved screen shows whatever the tab did, so use ⌘K after printing something secret.

If `terminal_state.json` can't be read, it is moved to `terminal_state.damaged.json` and Histone starts fresh.

## System

Processor, memory, storage, battery and the eight busiest programs, by memory or processor use. ✕ ends a program as in Ports, after making sure, and forces it to with ⌥ held.

It is updated every two seconds while it is visible, and not at all otherwise. Storage and battery change slowly, so they are read every ten seconds. The list stays in place while the pointer is over it.

`sysinfo` can't read the programs of other users, so those come from `ps`.

## Network Probe

Shows whether the network inspects, filters or blocks connections, and which product does it. Nothing runs until you click; a full run takes a few seconds. It contacts example.com, github.com, gitlab.com, captive.apple.com, 1.1.1.1, 8.8.8.8 and test pages of Fortinet, Sophos and Cisco, which a network administrator may see.

| Guard | Certificate issued by | Block page, header or redirect | DNS or proxy |
| --- | --- | --- | --- |
| Fortinet | Fortinet, FortiGate | FortiGuard, FortiGate, `fgtauth` | 208.91.112.55, FortiGuard DNS servers |
| Sophos | Sophos, Cyberoam, Astaro | the same, `xgfirewall`, its block sentence | |
| Cisco Umbrella | Cisco, Umbrella, OpenDNS | Umbrella, OpenDNS, `block.opendns.com` | 146.112.61.x, OpenDNS servers |
| Others | their name | their name or domain | their name in an alias or proxy address |

The others are Palo Alto, Zscaler, SonicWall, Securly, Lightspeed, Smoothwall, Barracuda, ContentKeeper, Linewize and iBoss. The full list of words is `VENDORS` in `network_probe.rs`.

- **Certificates** are checked against the public authorities that come with macOS, not the keychain, where an organisation may have added its own. Any other issuer counts as "Custom / Org CA".
- **Pages** that the site itself sent, proven by its certificate, never count as block pages. Without that rule, the test pages of Fortinet and Sophos raise an alarm on every network.
- **DNS** answers are compared with 1.1.1.1. Different addresses alone aren't filtering, because large sites have many.
- **VPN ports** don't answer strangers. "Open" there means that packets leave your network.

The tests connect directly, even if macOS is set to use a proxy.

## Settings

At the bottom of the sidebar, or ⌘, from anywhere. Every change applies and is saved at once, in `~/Library/Application Support/com.local.histone/settings.json`. Unknown values in that file are replaced by the defaults, and a damaged file is moved to `settings.damaged.json`.

- **Appearance:** theme, accent, density, a sidebar with icons only, the Terminal's tabs down the side instead of across the top, the size of its text, album art as ASCII and album art in the accent's color. The small covers of other apps are tinted, but stay pictures.
- **Sidebar & Modules:** what opens at launch, and the order and visibility of modules. Drag them or use the arrows. The last visible module can't be hidden.

The window opens where it was, and as large as it was. macOS keeps that in the app's preferences.

## Look

`src/styles/tokens.css` has every color. Backgrounds, lines, text and the terminal are all made from `--hue`, so an accent only names its hue and the whole app follows. Monochrome takes the hue away. Red, green and the terminal's own colors stay as they are. A test checks that text is readable with every accent in both themes.

The icons are in `src/modules/shared/icons.js`, drawn on a grid of 16 by 16 with straight strokes and square dots. The app icon is DNA wrapped around a histone, written in A, C, G and T: `src-tauri/icons/icon.svg`. Small sizes have simpler drawings of their own, `icon-64.svg`, `icon-32.svg` and `icon-16.svg`. Inside the app, `shared/logo.js` draws the same shape in the colors of the accent.

## Add a module

1. Write `src/modules/<name>.js` and add it to `MODULES` in `src/main.js`. The comment there lists what a module needs. It then shows up in the sidebar and in Settings by itself.
2. If it needs Rust, write `src-tauri/src/modules/<name>.rs`, name it in `modules/mod.rs`, and register its commands in `lib.rs`. Start helpers that keep running through `guard.rs`, so that they end with Histone even after a crash.

`src/modules/shared/kill.js` has the button that ends a program, with its ⌥ state. `shared/confirm.js` asks "Are you sure?".

Two things keep memory low. Tauri sends every event as a script, and WebKit holds on to recent ones, so send large data as the answer to a command instead, as `get_artwork` and `terminal_read` do. And stop timers in `unmount` and while `document.hidden` is true.

Three things keep the processor idle. Starting a program such as `ps` or `media-control` costs more than anything else here, so ask only for what can be seen, as `now_playing_watch` does. Write to the page only what has changed. And give whatever moves all the time `contain: strict` and a layer of its own, as the slider has, or WebKit paints the whole page with it.

To replace `media-control`, write another `MediaBridge` in `now_playing.rs`. The interface doesn't change.

## Tests

```bash
cd src-tauri && cargo test
```

```bash
node --test tests/*.test.mjs
```

Two more use the internet. One asks lrclib.net for an old folk song, the other runs the whole Network Probe and prints the result:

```bash
cd src-tauri && cargo test lyrics -- --ignored
```

```bash
cd src-tauri && cargo test real_network -- --ignored --nocapture
```

## License

MIT, © 2026 Adip B. See [LICENSE](LICENSE).

The terminal uses [xterm.js](https://github.com/xtermjs/xterm.js), which is also under the MIT License. Its copyright notice is in `src/vendor/xterm/LICENSE`.
