//! JSON files in the app's data folder, where modules keep what outlives a restart.

use std::fmt::Display;
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use serde::de::DeserializeOwned;
use serde::Serialize;
use tauri::{AppHandle, Manager};

pub fn path(app: &AppHandle, file: &str) -> Result<PathBuf, String> {
    let folder = app.path().app_data_dir().map_err(describe)?;
    Ok(folder.join(file))
}

/// Gives the defaults if there is no file yet, or if it can't be understood.
pub fn read<T: DeserializeOwned + Default>(path: &Path) -> Result<T, String> {
    let json = match fs::read(path) {
        Ok(json) => json,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(T::default()),
        Err(error) => return Err(describe(error)),
    };
    serde_json::from_slice(&json).or_else(|_| {
        // Moved aside rather than overwritten by the next save.
        fs::rename(path, path.with_extension("damaged.json")).map_err(describe)?;
        Ok(T::default())
    })
}

/// Replaces the file in one step, so quitting halfway can't damage it.
pub fn write<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let json = serde_json::to_vec_pretty(value).map_err(describe)?;
    replace(path, &json).map_err(describe)
}

/// The same for a file of any kind.
pub fn replace(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(folder) = path.parent() {
        fs::create_dir_all(folder)?;
    }
    let new = path.with_extension("new");
    // Such as commands from the terminal: private, so only the user may read them.
    OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&new)
        .and_then(|mut file| file.write_all(bytes))
        .and_then(|()| fs::rename(&new, path))
}

pub fn describe(error: impl Display) -> String {
    format!("{error:#}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn survives_missing_and_damaged_files() {
        let folder = env::temp_dir().join(format!("histone-storage-{}", std::process::id()));
        let path = folder.join("numbers.json");
        assert!(read::<Vec<u32>>(&path).unwrap().is_empty());

        write(&path, &vec![1, 2]).unwrap();
        assert_eq!(read::<Vec<u32>>(&path).unwrap(), [1, 2]);
        let mode = fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);

        fs::write(&path, "[1, 2").unwrap();
        assert!(read::<Vec<u32>>(&path).unwrap().is_empty());
        let kept = fs::read_to_string(folder.join("numbers.damaged.json")).unwrap();
        assert_eq!(kept, "[1, 2");
        fs::remove_dir_all(folder).unwrap();
    }
}
