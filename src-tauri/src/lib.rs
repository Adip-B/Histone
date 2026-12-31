mod guard;
mod modules;
mod objc;
mod quit;
mod window;

use modules::now_playing::{self, NowPlaying, Watch};
use modules::ports::{self, Ports};
use modules::settings::{self, Settings};
use modules::system::{self, Monitor};
use modules::terminal::{self, Terminals};
use modules::{audio_output, links, lyrics, network_probe};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};

pub fn run() {
    tauri::Builder::default()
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
            lyrics::lyrics_find,
            terminal::terminal_spawn,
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
            quit::quit,
        ])
        .on_page_load(|webview, page| {
            if page.event() == PageLoadEvent::Started {
                webview.state::<Terminals>().shutdown();
                webview.state::<Ports>().shutdown();
                webview.state::<NowPlaying>().watch(Watch::None);
            }
        })
        .on_window_event(|window, event| {
            // Like other Mac apps, closing the window doesn't quit. Hiding it
            // keeps the page, and with it every terminal's screen.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.app_handle().hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("Histone could not start")
        .run(|app, event| match event {
            RunEvent::Ready => quit::start(app),
            RunEvent::Reopen { .. } => show_window(app),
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
        let _ = window.set_focus();
    }
}
