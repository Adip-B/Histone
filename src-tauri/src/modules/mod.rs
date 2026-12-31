//! One file per utility. Each owns its state, commands and events; `lib.rs`
//! only wires them into the app. `storage` is shared by those that save something.

pub mod audio_output;
pub mod editor;
pub mod git;
pub mod gpu;
pub mod links;
pub mod lyrics;
pub mod network_probe;
pub mod now_playing;
pub mod ports;
pub mod presets;
pub mod settings;
pub mod storage;
pub mod system;
pub mod terminal;
