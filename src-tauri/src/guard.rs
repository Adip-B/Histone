//! Long-running helper processes that can't outlive Histone.

use std::process::Command;

/// Waits until its input closes, then kills the helper.
///
/// It ignores the signals that Ctrl+C in a terminal sends to everything started
/// there, so that it outlives Histone for long enough.
const GUARD: &str = r#"
trap '' HUP INT TERM
"$@" </dev/null &
exec >&- 2>/dev/null
read -r _
kill -KILL $!
wait $!
"#;

/// Makes a helper end together with Histone, even if Histone crashes: its side
/// of the pipe to the guard closes in any case.
///
/// Start it with a piped stdin, and stop it with `Child::wait`, which closes
/// that pipe first. `Child::kill` would only end the guard.
pub fn guarded(helper: &Command) -> Command {
    let mut command = Command::new("/bin/sh");
    command
        .args(["-c", GUARD, "histone-guard"])
        .arg(helper.get_program())
        .args(helper.get_args());
    command
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read};
    use std::process::{Child, Stdio};

    fn start(script: &str) -> Child {
        let mut helper = Command::new("/bin/sh");
        helper.args(["-c", script]);
        guarded(&helper)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap()
    }

    #[test]
    fn helper_ends_with_the_app() {
        let mut child = start("echo $$; exec sleep 1000");
        let mut pid = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut pid)
            .unwrap();
        let is_running = || {
            Command::new("/bin/ps")
                .args(["-p", pid.trim()])
                .stdout(Stdio::null())
                .status()
                .unwrap()
                .success()
        };
        assert!(is_running());
        // What happens to the pipe when Histone is gone.
        drop(child.stdin.take());
        child.wait().unwrap();
        assert!(!is_running());
    }

    #[test]
    fn helper_reports_its_own_end() {
        let mut child = start("echo bye; exit 3");
        let mut output = String::new();
        let mut stdout = child.stdout.take().unwrap();
        // Must end although the guard is still there.
        stdout.read_to_string(&mut output).unwrap();
        assert_eq!(output, "bye\n");
        assert_eq!(child.wait().unwrap().code(), Some(3));
    }
}
