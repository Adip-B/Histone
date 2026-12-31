//! Opens web addresses in the browser. The page itself never leaves the app.

use std::process::{Command, Stdio};

/// Terminals show text from anywhere, so nothing but a web address gets through: no
/// files, and no addresses that make another app do something.
#[tauri::command(async)]
pub fn open_link(url: String) -> Result<(), String> {
    if !is_web_address(&url) {
        return Err("Only web addresses can be opened".into());
    }
    let status = Command::new("/usr/bin/open")
        .args(["-u", &url])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|error| error.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err("macOS found no app for it".into())
    }
}

fn is_web_address(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("http://")
        .or_else(|| lower.strip_prefix("https://"));
    rest.is_some_and(|rest| !rest.is_empty() && !rest.starts_with('/'))
        && !url.contains(|letter: char| letter.is_control() || letter.is_whitespace())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_web_addresses_are_opened() {
        for url in [
            "http://localhost:3000",
            "https://example.com/a?b=c#d",
            "HTTPS://A.test",
        ] {
            assert!(is_web_address(url), "{url}");
        }
        for url in [
            "",
            "http://",
            "https:///etc/hosts",
            "file:///etc/hosts",
            "ftp://a.test",
            "javascript:alert(1)",
            "-a Calculator",
            "http://a.test\n-a",
            "http://a b",
            "x http://a.test",
        ] {
            assert!(!is_web_address(url), "{url}");
        }
    }
}
