//! Lyrics from lrclib.net, a free and open collection that needs no account.
//!
//! The service is only asked when someone opens the lyrics of a song. It then learns
//! the title, artist, album and length, and nothing else.

use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};

const SERVICE: &str = "https://lrclib.net/api";
/// In seconds, for each question.
const TIME_LIMIT: &str = "8";
/// How many seconds a recording may differ from the one that is playing.
const TOLERANCE: f64 = 4.0;
/// More than any song has. The text comes from strangers.
const MAX_LINES: usize = 1000;

#[derive(Debug, PartialEq, Serialize)]
pub struct Line {
    /// In seconds from the start, or `None` if nobody has timed the words.
    at: Option<f64>,
    text: String,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Lyrics {
    is_instrumental: bool,
    is_synced: bool,
    lines: Vec<Line>,
}

/// What the service has about one recording.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Record {
    duration: Option<f64>,
    instrumental: bool,
    plain_lyrics: Option<String>,
    synced_lyrics: Option<String>,
}

/// `None` if the service doesn't know the song.
#[tauri::command(async)]
pub fn lyrics_find(
    title: String,
    artist: Option<String>,
    album: Option<String>,
    duration: Option<f64>,
) -> Result<Option<Lyrics>, String> {
    let artist = artist.unwrap_or_default();
    let length = duration.filter(|seconds| *seconds > 0.0);
    for (title, artist) in names(&title, &artist) {
        let mut exact = vec![
            ("track_name", title.clone()),
            ("artist_name", artist.clone()),
        ];
        // A wrong album would rule out the right song, so it is only asked for here.
        exact.extend(
            album
                .clone()
                .filter(|name| !name.is_empty())
                .map(|name| ("album_name", name)),
        );
        exact.extend(length.map(|seconds| ("duration", format!("{seconds:.0}"))));
        if let Some(json) = ask("get", &exact)? {
            let found = serde_json::from_slice::<Record>(&json).ok().and_then(read);
            if found.is_some() {
                return Ok(found);
            }
        }
        let similar = [("track_name", title), ("artist_name", artist)];
        if let Some(json) = ask("search", &similar)? {
            let records = serde_json::from_slice(&json).unwrap_or_default();
            let found = closest(records, length).and_then(read);
            if found.is_some() {
                return Ok(found);
            }
        }
    }
    Ok(None)
}

/// What the song may be called, best guess first. Videos are often named "Artist - Song
/// (Official Video)" and carry the name of a channel as their artist.
fn names(title: &str, artist: &str) -> Vec<(String, String)> {
    let title = without_remarks(title);
    let mut names = Vec::new();
    if let Some((left, right)) = title.split_once(" - ") {
        names.push((right.trim().to_owned(), left.trim().to_owned()));
    }
    if !artist.is_empty() {
        names.insert(0, (title, artist.to_owned()));
    }
    names
}

/// Drops brackets that are about the video, not the song.
fn without_remarks(title: &str) -> String {
    const REMARKS: [&str; 8] = [
        "official", "video", "lyric", "audio", "visuali", "remaster", "[hd]", "(hd)",
    ];
    let mut kept = title.to_owned();
    for (open, close) in [('(', ')'), ('[', ']')] {
        let mut from = 0;
        while let Some(start) = kept[from..].find(open).map(|at| at + from) {
            let Some(end) = kept[start..].find(close).map(|at| at + start + 1) else {
                break;
            };
            let remark = kept[start..end].to_lowercase();
            if REMARKS.iter().any(|word| remark.contains(word)) {
                kept.replace_range(start..end, "");
            } else {
                from = end;
            }
        }
    }
    kept.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The answer, or `None` if there is nothing under that name.
fn ask(question: &str, fields: &[(&str, String)]) -> Result<Option<Vec<u8>>, String> {
    let mut command = Command::new("/usr/bin/curl");
    command.args(["--silent", "--get", "--proto", "=https"]);
    command.args(["--max-time", TIME_LIMIT, "--max-filesize", "4000000"]);
    command.args(["--user-agent", "Histone", "--write-out", "\n%{http_code}"]);
    for (name, value) in fields {
        // With a name in front, curl never takes the value for a file to read.
        command.args(["--data-urlencode", &format!("{name}={value}")]);
    }
    let output = command
        .arg(format!("{SERVICE}/{question}"))
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("curl could not start: {error}"))?;
    if !output.status.success() {
        return Err("lrclib.net can't be reached".into());
    }
    let mut body = output.stdout;
    let end = body.iter().rposition(|&byte| byte == b'\n').unwrap_or(0);
    let code = String::from_utf8_lossy(&body[end..]).trim().to_owned();
    body.truncate(end);
    match code.as_str() {
        "200" => Ok(Some(body)),
        "404" => Ok(None),
        _ => Err(format!("lrclib.net answered with an error ({code})")),
    }
}

/// Timed words of a recording as long as this one, or whatever comes nearest to that.
fn closest(records: Vec<Record>, length: Option<f64>) -> Option<Record> {
    let distance = |record: &Record| match (length, record.duration) {
        (Some(length), Some(duration)) => (length - duration).abs(),
        _ => 0.0,
    };
    records
        .into_iter()
        .filter(|record| record.synced_lyrics.is_some() || record.plain_lyrics.is_some())
        .filter_map(|mut record| {
            // The words of another recording are right, but not when they are sung.
            if distance(&record) > TOLERANCE {
                record.synced_lyrics = None;
                record.plain_lyrics.as_ref()?;
            }
            Some(record)
        })
        .min_by(|a, b| {
            let rank = |record: &Record| (record.synced_lyrics.is_none(), distance(record));
            rank(a)
                .partial_cmp(&rank(b))
                .unwrap_or(std::cmp::Ordering::Equal)
        })
}

fn read(record: Record) -> Option<Lyrics> {
    let mut lines = record
        .synced_lyrics
        .as_deref()
        .map(timed)
        .unwrap_or_default();
    let is_synced = !lines.is_empty();
    if !is_synced {
        let plain = record.plain_lyrics.as_deref().unwrap_or_default().trim();
        lines = plain
            .lines()
            .filter(|_| !plain.is_empty())
            .map(|text| Line {
                at: None,
                text: text.trim().to_owned(),
            })
            .collect();
    }
    lines.truncate(MAX_LINES);
    (record.instrumental || !lines.is_empty()).then_some(Lyrics {
        is_instrumental: record.instrumental,
        is_synced,
        lines,
    })
}

/// Reads the LRC format: "[01:23.45] words", with one time or several in front.
fn timed(text: &str) -> Vec<Line> {
    let mut lines = Vec::new();
    for line in text.lines() {
        let mut rest = line.trim();
        let mut times = Vec::new();
        while let Some((stamp, after)) =
            rest.strip_prefix('[').and_then(|rest| rest.split_once(']'))
        {
            // Others, such as "[ar:Someone]", are about the file.
            let Some(at) = parse_stamp(stamp) else { break };
            times.push(at);
            rest = after.trim_start();
        }
        lines.extend(times.into_iter().map(|at| Line {
            at: Some(at),
            text: rest.to_owned(),
        }));
    }
    lines.sort_by(|a, b| a.at.partial_cmp(&b.at).unwrap_or(std::cmp::Ordering::Equal));
    lines
}

fn parse_stamp(stamp: &str) -> Option<f64> {
    let (minutes, seconds) = stamp.split_once(':')?;
    let minutes: u32 = minutes.trim().parse().ok()?;
    let seconds: f64 = seconds.trim().parse().ok()?;
    (0.0..60.0)
        .contains(&seconds)
        .then_some(f64::from(minutes) * 60.0 + seconds)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(duration: f64, synced: Option<&str>, plain: Option<&str>) -> Record {
        Record {
            duration: Some(duration),
            instrumental: false,
            plain_lyrics: plain.map(Into::into),
            synced_lyrics: synced.map(Into::into),
        }
    }

    #[test]
    fn reads_times_in_any_order() {
        let lines = timed(
            "[ar:Nobody]\n[00:12.50] second\n[01:02.00][00:01] twice\n[00:70.00] no\nno time",
        );
        let found: Vec<_> = lines
            .iter()
            .map(|line| (line.at.unwrap(), line.text.as_str()))
            .collect();
        assert_eq!(found, [(1.0, "twice"), (12.5, "second"), (62.0, "twice")]);
    }

    #[test]
    fn prefers_timed_words_of_the_same_length() {
        let records = || {
            vec![
                record(300.0, Some("[00:01.00] live"), Some("live")),
                record(201.0, None, Some("untimed")),
                record(202.0, Some("[00:01.00] right"), None),
            ]
        };
        let lyrics = read(closest(records(), Some(200.0)).unwrap()).unwrap();
        assert!(lyrics.is_synced);
        assert_eq!(lyrics.lines[0].text, "right");
    }

    #[test]
    fn does_not_use_the_times_of_a_different_recording() {
        let other = vec![record(300.0, Some("[00:01.00] words"), Some("words"))];
        let lyrics = read(closest(other, Some(200.0)).unwrap()).unwrap();
        assert!(!lyrics.is_synced);
        assert_eq!(lyrics.lines[0].at, None);
        assert!(closest(
            vec![record(300.0, Some("[00:01.00] words"), None)],
            Some(200.0)
        )
        .is_none());
    }

    #[test]
    fn guesses_the_song_behind_a_video() {
        assert_eq!(
            names(
                "North Pier - Glass Lake (Official Video) [HD]",
                "NorthPierVEVO"
            ),
            [
                (
                    "North Pier - Glass Lake".to_owned(),
                    "NorthPierVEVO".to_owned()
                ),
                ("Glass Lake".to_owned(), "North Pier".to_owned()),
            ]
        );
        assert_eq!(
            names("Glass Lake (Part Two)", "North Pier")[0].0,
            "Glass Lake (Part Two)"
        );
        assert!(names("Glass Lake", "").is_empty());
    }

    #[test]
    fn knows_an_instrumental_and_an_empty_answer() {
        let instrumental = Record {
            instrumental: true,
            ..Record::default()
        };
        assert!(read(instrumental).unwrap().is_instrumental);
        assert_eq!(read(Record::default()), None);
        assert_eq!(read(record(1.0, Some(""), Some("  "))), None);
    }

    /// Asks the real service: `cargo test lyrics -- --ignored`
    #[test]
    #[ignore = "needs the internet"]
    fn finds_a_well_known_song() {
        let find = |title: &str, artist: Option<&str>| {
            lyrics_find(title.into(), artist.map(Into::into), None, None).unwrap()
        };
        let lyrics = find(
            "Scarborough Fair (Official Video)",
            Some("Simon & Garfunkel"),
        )
        .unwrap();
        assert!(lyrics.lines.len() > 5);
        assert_eq!(lyrics.is_synced, lyrics.lines[0].at.is_some());
        assert_eq!(
            find("Zzqx no such song 81723", Some("Nobody at all 5521")),
            None
        );
    }
}
