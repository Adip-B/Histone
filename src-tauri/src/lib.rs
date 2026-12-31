mod guard;
mod modules;
mod notify;
mod objc;
mod quit;
mod visor;
mod window;

use modules::now_playing::{self, NowPlaying, Watch};
use modules::ports::{self, Ports};
use modules::settings::{self, Settings};
use modules::system::{self, Monitor};
use modules::terminal::{self, Terminals};
use modules::{audio_output, editor, links, lyrics, network_probe, presets};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};

pub fn run() {
    tauri::Builder::default()
        .plugin(visor::plugin())
        .manage(NowPlaying::new())
        .manage(Terminals::default())
        .manage(Ports::default())
        .manage(Monitor::default())
        .manage(Settings::default())
        .setup(|app| {
            settings::start(app.handle(), &app.state());
            window::start(app);
            now_playing::start(app.handle());
            audio_output::start(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            now_playing::get_now_playing,
            now_playing::get_artwork,
            now_playing::get_media_bridge_status,
            now_playing::now_playing_watch,
            now_playing::media_command,
            now_playing::media_seek,
            now_playing::media_dismiss,
            now_playing::media_open_app,
            audio_output::audio_outputs,
            audio_output::audio_set_output,
            links::open_link,
            editor::editors_list,
            editor::file_open,
            editor::files_find,
            lyrics::lyrics_find,
            terminal::terminal_spawn,
            terminal::terminal_sessions,
            terminal::terminal_attach,
            terminal::terminal_signal,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_read,
            terminal::terminal_kill,
            terminal::terminal_at_prompt,
            terminal::terminal_running,
            terminal::terminal_get_cwd,
            modules::git::terminal_git_branch,
            terminal::terminal_load_state,
            terminal::terminal_save_arrangement,
            terminal::terminal_delete_arrangement,
            terminal::terminal_save_last_session,
            terminal::terminal_save_screen,
            terminal::terminal_load_screen,
            presets::presets_find,
            presets::presets_agree,
            presets::presets_forget,
            presets::presets_write,
            ports::ports_list,
            ports::ports_kill,
            ports::ports_stream_logs,
            ports::ports_stop_logs,
            system::system_get_snapshot,
            system::system_kill_process,
            network_probe::network_run_full_probe,
            network_probe::network_probe_custom,
            settings::settings_load,
            settings::settings_save,
            settings::settings_reset,
            notify::notify,
            visor::visor_problem,
            visor::visor_toggle,
            visor::visor_leave,
            quit::quit,
        ])
        .on_page_load(|webview, page| {
            if page.event() == PageLoadEvent::Started {
                webview.state::<Terminals>().detach();
                webview.state::<Ports>().shutdown();
                webview.state::<NowPlaying>().watch(Watch::None);
            }
        })
        .on_window_event(|window, event| match event {
            // Like other Mac apps, closing the window doesn't quit. Hiding it
            // keeps the page, and with it every terminal's screen.
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let app = window.app_handle();
                if !visor::close(app) {
                    let _ = app.hide();
                }
            }
            WindowEvent::Focused(false) => visor::lost_focus(window.app_handle()),
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("Histone could not start")
        .run(|app, event| match event {
            RunEvent::Ready => quit::start(app),
            RunEvent::Reopen { .. } => {
                visor::leave(app);
                show_window(app);
            }
            RunEvent::Exit => {
                app.state::<Terminals>().shutdown();
                app.state::<Ports>().shutdown();
                app.state::<NowPlaying>().shutdown();
            }
            _ => {}
        });
}

/// Brings the window back, after a click on the Dock icon or for a question.
fn show_window(app: &AppHandle) {
    let _ = app.show();
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        // A window that isn't there can't get the focus.
        let _ = window.show();
        let _ = window.set_focus();
    }
}
