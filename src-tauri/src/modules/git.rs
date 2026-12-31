//! Which branch a folder is on, for the terminal's status line.
//!
//! Reads the two small files that say so and never runs `git`, which could wait for
//! locks or run what a repository's own configuration asks for.

use std::fs;
use std::path::{Path, PathBuf};

/// The branch, or the start of the commit's name if none is checked out.
#[tauri::command(async)]
pub fn terminal_git_branch(cwd: String) -> Option<String> {
    let folder = Path::new(&cwd);
    if !folder.is_absolute() {
        return None;
    }
    folder.ancestors().find_map(git_folder).and_then(head_of)
}

/// `.git` is a folder, or in worktrees and submodules a file that names one.
fn git_folder(folder: &Path) -> Option<PathBuf> {
    let git = folder.join(".git");
    if git.is_dir() {
        return Some(git);
    }
    if !git.is_file() {
        return None;
    }
    let text = fs::read_to_string(git).ok()?;
    Some(folder.join(text.strip_prefix("gitdir:")?.trim()))
}

fn head_of(git: PathBuf) -> Option<String> {
    let head = fs::read_to_string(git.join("HEAD")).ok()?;
    let head = head.trim();
    match head.strip_prefix("ref:") {
        Some(name) => {
            let name = name.trim();
            Some(name.strip_prefix("refs/heads/").unwrap_or(name).to_owned())
        }
        None => head.get(..7).map(str::to_owned),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_branch_from_anywhere_inside() {
        let root = std::env::temp_dir().join(format!("histone-git-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let deep = root.join("project/src/deep");
        fs::create_dir_all(&deep).unwrap();
        fs::create_dir_all(root.join("project/.git/worktrees/other")).unwrap();
        fs::create_dir_all(root.join("other")).unwrap();
        let branch = |path: &Path| terminal_git_branch(path.to_string_lossy().into_owned());
        let head = root.join("project/.git/HEAD");

        fs::write(&head, "ref: refs/heads/feature/spool\n").unwrap();
        assert_eq!(branch(&deep).as_deref(), Some("feature/spool"));

        fs::write(&head, "0123456789abcdef0123456789abcdef01234567\n").unwrap();
        assert_eq!(branch(&deep).as_deref(), Some("0123456"));

        // A worktree elsewhere, with a path relative to it.
        fs::write(
            root.join("other/.git"),
            "gitdir: ../project/.git/worktrees/other\n",
        )
        .unwrap();
        fs::write(
            root.join("project/.git/worktrees/other/HEAD"),
            "ref: refs/heads/fix\n",
        )
        .unwrap();
        assert_eq!(branch(&root.join("other")).as_deref(), Some("fix"));

        assert_eq!(branch(&root), None);
        assert_eq!(terminal_git_branch("relative".into()), None);
        fs::remove_dir_all(&root).unwrap();
    }
}
