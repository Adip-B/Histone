//! Finds out what stands between this Mac and the internet: inspected
//! connections, web filters, tampered DNS, closed ports, proxies.
//!
//! Everything runs when asked and never by itself. The work is done by tools
//! that come with macOS, each with a time limit, plus plain sockets for the
//! ports: `nc` can't tell whether a UDP packet got through, and starting it
//! takes longer than many answers.
//!
//! What counts as evidence: a page whose certificate is valid for its site and
//! comes from a public authority was sent by the site itself, so no word in it
//! says anything about this network. That matters, because the vendors' own test
//! pages are full of their names and even say "Web Page Blocked".

use std::collections::BTreeSet;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream, ToSocketAddrs, UdpSocket};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;

/// Hosts nobody has a reason to filter.
const TLS_HOSTS: [&str; 2] = ["example.com", "github.com"];
const BASELINE: &str = "https://example.com";
/// The first is like any other, the others are made to be filtered: by Sophos
/// and most others as malware, and by Cisco Umbrella as phishing. Both are safe.
const DNS_HOSTS: [&str; 3] = ["example.com", "sophostest.com", "internetbadguys.com"];

const PORTS: [Port; 8] = [
    Port::tcp(80, "HTTP", ["1.1.1.1", "example.com"]),
    Port::tcp(443, "HTTPS", ["1.1.1.1", "example.com"]),
    Port::udp(443, "QUIC / HTTP3"),
    Port::tcp(22, "SSH", ["github.com", "gitlab.com"]),
    Port::udp(53, "DNS"),
    Port::tcp(853, "DNS over TLS", ["1.1.1.1", "8.8.8.8"]),
    Port::udp(1194, "OpenVPN"),
    Port::udp(51820, "WireGuard"),
];

const PORT_LIMIT: Duration = Duration::from_secs(2);
const TOOL_LIMIT: Duration = Duration::from_secs(7);
/// Block pages are short. More of a page is never read, let alone kept.
const READ_LIMIT: u64 = 64 * 1024;

// ---------------------------------------------------------------------------
// What the frontend sees
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FullProbeReport {
    pub tls: Vec<TlsCheck>,
    pub web: Vec<WebCheck>,
    pub dns: DnsReport,
    pub ports: Vec<PortCheck>,
    pub gateway: GatewayHealth,
    pub system_proxy: SystemProxy,
    /// Such as `["Sophos"]`. Empty if nothing was found.
    pub detected_guards: Vec<String>,
    /// What gave each of them away.
    pub guard_signals: Vec<DetectedGuard>,
    /// Milliseconds since 1970.
    pub finished_at: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomProbeResult {
    pub host: String,
    pub port: u16,
    pub url: String,
    /// `None` for addresses, which need no DNS.
    pub dns: Option<DnsComparison>,
    /// `None` where no HTTPS is expected.
    pub tls: Option<TlsCheck>,
    pub web: WebCheck,
    pub reachable: bool,
    pub latency_ms: Option<f64>,
    pub detected_guards: Vec<String>,
    pub guard_signals: Vec<DetectedGuard>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedGuard {
    pub guard: String,
    pub signal: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TlsCheck {
    pub host: String,
    /// "clear", "inspected", "unverified" (not public, but no sign of
    /// inspection either) or "error" (no certificate received).
    pub status: &'static str,
    /// As the certificate has it, such as `/C=US/O=Let's Encrypt/CN=YE2`.
    pub issuer: Option<String>,
    pub issuer_name: Option<String>,
    pub vendor: Option<String>,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebCheck {
    pub label: String,
    pub url: String,
    /// "clear", "filtered" (something else answered), "blocked" (no answer,
    /// though other sites do) or "error".
    pub status: &'static str,
    pub http_code: Option<u16>,
    pub location: Option<String>,
    pub vendor: Option<String>,
    pub reason: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DnsReport {
    pub servers: Vec<String>,
    pub comparisons: Vec<DnsComparison>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DnsComparison {
    pub domain: String,
    /// "clear", "filtered", "differs" (other addresses, and no telling whether
    /// they are real) or "error".
    pub status: &'static str,
    /// The server that answered.
    pub server: Option<String>,
    pub local_answers: Vec<String>,
    pub doh_answers: Vec<String>,
    pub vendor: Option<String>,
    pub reason: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortCheck {
    pub port: u16,
    /// "TCP" or "UDP".
    pub protocol: &'static str,
    pub label: &'static str,
    /// "open", "blocked" or "unknown".
    pub status: &'static str,
    pub latency_ms: Option<f64>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayHealth {
    /// Such as "en0".
    pub interface: Option<String>,
    /// Such as "Wi-Fi".
    pub interface_name: Option<String>,
    pub gateway: Option<String>,
    pub gateway_ping: Option<Ping>,
    pub internet_ping: Option<Ping>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ping {
    /// `None` if nothing came back.
    pub average_ms: Option<f64>,
    pub loss_percent: f64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemProxy {
    pub enabled: bool,
    pub pac_url: Option<String>,
    pub http_proxy: Option<String>,
    pub https_proxy: Option<String>,
    pub socks_proxy: Option<String>,
}

// ---------------------------------------------------------------------------
// Vendors, and what gives them away
// ---------------------------------------------------------------------------

struct Vendor {
    name: &'static str,
    /// In the issuer of a certificate. All of these in lower case.
    issuers: &'static [&'static str],
    /// In a block page, its headers or the address of a redirect.
    pages: &'static [&'static str],
}

const VENDORS: [Vendor; 13] = [
    Vendor {
        name: "Fortinet",
        issuers: &["fortinet", "fortigate"],
        pages: &["fortiguard", "fortigate", "fortinet", "fgtauth"],
    },
    Vendor {
        name: "Sophos",
        issuers: &["sophos", "cyberoam", "astaro"],
        pages: &["sophos", "xgfirewall", "cyberoam", "astaro"],
    },
    Vendor {
        name: "Palo Alto",
        issuers: &["palo alto", "pan-os"],
        pages: &["palo alto networks", "pan-url-filtering"],
    },
    Vendor {
        name: "Zscaler",
        issuers: &["zscaler"],
        pages: &["zscaler"],
    },
    Vendor {
        name: "Cisco Umbrella",
        issuers: &["cisco", "umbrella", "opendns"],
        pages: &["umbrella", "opendns"],
    },
    Vendor {
        name: "SonicWall",
        issuers: &["sonicwall", "sonicos"],
        pages: &["sonicwall"],
    },
    Vendor {
        name: "Securly",
        issuers: &["securly"],
        pages: &["securly"],
    },
    Vendor {
        name: "Lightspeed",
        issuers: &["lightspeed"],
        pages: &["lightspeed", "lsfilter"],
    },
    Vendor {
        name: "Smoothwall",
        issuers: &["smoothwall"],
        pages: &["smoothwall"],
    },
    Vendor {
        name: "Barracuda",
        issuers: &["barracuda"],
        pages: &["barracuda", "cudasvc"],
    },
    Vendor {
        name: "ContentKeeper",
        issuers: &["contentkeeper"],
        pages: &["contentkeeper"],
    },
    Vendor {
        name: "Linewize",
        issuers: &["linewize"],
        pages: &["linewize"],
    },
    Vendor {
        name: "iBoss",
        issuers: &["iboss"],
        pages: &["iboss"],
    },
];

/// Phrases of block pages that don't name their maker.
const PHRASES: [(&str, &str); 4] = [
    ("violation of your internet usage policy", "Fortinet"),
    ("access to this web site is blocked", "Sophos"),
    ("blocked in accordance with company policy", "Palo Alto"),
    ("content filtering service", "SonicWall"),
];

/// "Web Page Blocked" is used by both Fortinet and Palo Alto, so it says that a
/// filter answered, but not which.
const BLOCK_WORDS: [&str; 8] = [
    "web page blocked",
    "page is blocked",
    "site is blocked",
    "site blocked",
    "has been blocked",
    "access blocked",
    "access denied",
    "content blocked",
];

const CUSTOM_CA: &str = "Custom / Org CA";
const CUSTOM_GUARD: &str = "Custom / Unknown MITM";
const UNKNOWN_FILTER: &str = "Unknown Filter";

/// Only asked when macOS can't build the chain, such as for sites that forget
/// to send all of it. Otherwise the chain itself is the proof.
const PUBLIC_CAS: [&str; 18] = [
    "digicert",
    "google trust services",
    "let's encrypt",
    "internet security research group",
    "cloudflare",
    "sectigo",
    "comodo",
    "usertrust",
    "globalsign",
    "amazon",
    "apple",
    "entrust",
    "godaddy",
    "starfield",
    "geotrust",
    "ssl corporation",
    "identrust",
    "microsoft",
];

/// Where blocked names lead with DNS filters.
fn sinkhole_vendor(address: Ipv4Addr) -> Option<&'static str> {
    match address.octets() {
        [146, 112, 61, _] => Some("Cisco Umbrella"),
        [208, 91, 112, 55] => Some("Fortinet"),
        _ => None,
    }
}

fn dns_server_vendor(server: &str) -> Option<&'static str> {
    match server {
        "208.67.222.222" | "208.67.220.220" | "208.67.222.123" | "208.67.220.123" => {
            Some("Cisco Umbrella")
        }
        "208.91.112.52" | "208.91.112.53" | "96.45.45.45" | "96.45.46.46" => Some("Fortinet"),
        _ => None,
    }
}

/// Whether a word starts with `needle`. Pages hold pictures as long runs of
/// letters, where short names can turn up by chance.
fn mentions(lowercase: &str, needle: &str) -> bool {
    lowercase.match_indices(needle).any(|(start, _)| {
        !lowercase[..start]
            .chars()
            .next_back()
            .is_some_and(char::is_alphanumeric)
    })
}

fn issuer_vendor(issuer: &str) -> Option<&'static str> {
    let issuer = issuer.to_lowercase();
    VENDORS
        .iter()
        .find(|vendor| vendor.issuers.iter().any(|word| mentions(&issuer, word)))
        .map(|vendor| vendor.name)
}

/// `except` is a host whose pages are free to talk about its owner.
fn page_vendor(text: &str, except: &str) -> Option<&'static str> {
    let text = text.to_lowercase();
    VENDORS
        .iter()
        .filter(|vendor| !vendor.pages.iter().any(|word| mentions(except, word)))
        .find(|vendor| vendor.pages.iter().any(|word| mentions(&text, word)))
        .map(|vendor| vendor.name)
}

/// Each guard once, with everything that gave it away. Those without a name only
/// count if no other was found: they are most likely the same one.
fn list_guards(signals: &mut Vec<DetectedGuard>) -> Vec<String> {
    let is_named = |guard: &str| guard != CUSTOM_GUARD && guard != UNKNOWN_FILTER;
    if signals.iter().any(|signal| is_named(&signal.guard)) {
        signals.retain(|signal| is_named(&signal.guard));
    } else if signals.iter().any(|signal| signal.guard == CUSTOM_GUARD) {
        signals.retain(|signal| signal.guard == CUSTOM_GUARD);
    }
    let mut guards: Vec<String> = Vec::new();
    for signal in signals {
        if !guards.contains(&signal.guard) {
            guards.push(signal.guard.clone());
        }
    }
    guards
}

fn tls_signal(check: &TlsCheck) -> Option<DetectedGuard> {
    let vendor = (check.status == "inspected").then_some(check.vendor.as_deref()?)?;
    Some(DetectedGuard {
        guard: if vendor == CUSTOM_CA {
            CUSTOM_GUARD.into()
        } else {
            vendor.into()
        },
        signal: format!("Certificate of {}", check.host),
    })
}

fn web_signal(check: &WebCheck) -> Option<DetectedGuard> {
    let guard = match (&check.vendor, check.status) {
        (Some(vendor), _) => vendor.as_str(),
        (None, "filtered") => UNKNOWN_FILTER,
        _ => return None,
    };
    Some(DetectedGuard {
        guard: guard.into(),
        signal: format!("{}: {}", check.label, check.reason),
    })
}

fn dns_signal(check: &DnsComparison) -> Option<DetectedGuard> {
    (check.status == "filtered").then(|| DetectedGuard {
        guard: check.vendor.as_deref().unwrap_or(UNKNOWN_FILTER).into(),
        signal: format!("DNS answer for {}", check.domain),
    })
}

// ---------------------------------------------------------------------------
// Running tools
// ---------------------------------------------------------------------------

struct Reply {
    /// `None` if it was stopped, for taking too long or for saying enough.
    code: Option<i32>,
    text: String,
}

/// Runs a tool until it ends, is out of time or has said `READ_LIMIT` bytes.
fn run(program: &str, args: &[&str], input: &str, limit: Duration) -> Option<Reply> {
    let mut child = Command::new(program)
        .args(args)
        .env("LC_ALL", "C")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut output = Vec::new();
        let _ = stdout.take(READ_LIMIT).read_to_end(&mut output);
        let _ = sender.send(output);
    });
    // Closing its input tells `openssl` that there is nothing more to send.
    let _ = child.stdin.take()?.write_all(input.as_bytes());

    let output = receiver.recv_timeout(limit);
    let has_ended = matches!(&output, Ok(output) if (output.len() as u64) < READ_LIMIT);
    if !has_ended {
        let _ = child.kill();
    }
    let status = child.wait().ok()?;
    // Even if it didn't end by itself, it may have said enough.
    let output = output
        .or_else(|_| receiver.recv_timeout(Duration::from_secs(1)))
        .unwrap_or_default();
    Some(Reply {
        code: has_ended.then(|| status.code()).flatten(),
        text: String::from_utf8_lossy(&output).into_owned(),
    })
}

fn milliseconds(duration: Duration) -> f64 {
    (duration.as_secs_f64() * 10_000.0).round() / 10.0
}

// ---------------------------------------------------------------------------
// Certificates
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, PartialEq)]
struct Certificate {
    issuer: String,
    /// Everyone who signed in the chain, the issuer included.
    signers: Vec<String>,
    /// Of `openssl`: 0 if the chain leads to an authority that macOS ships with.
    /// Certificates added to the keychain by an organisation don't count, which
    /// is the point.
    verify_code: Option<u32>,
    /// The sites it is valid for.
    names: Vec<String>,
}

impl Certificate {
    fn covers(&self, host: &str) -> bool {
        let host = host.to_lowercase();
        self.names.iter().any(|name| match name.strip_prefix("*.") {
            Some(parent) => host.split_once('.').is_some_and(|(_, rest)| rest == parent),
            None => *name == host,
        })
    }

    fn is_public(&self) -> bool {
        // 10: expired, 20 and 21: part of the chain is missing.
        match self.verify_code {
            Some(0) => true,
            Some(10 | 20 | 21) => {
                let issuer = self.issuer.to_lowercase();
                PUBLIC_CAS.iter().any(|name| mentions(&issuer, name))
            }
            _ => false,
        }
    }
}

/// `address` is where to connect, which doesn't have to be what DNS says.
fn read_certificate(address: &str, host: &str, port: u16) -> Option<Certificate> {
    let target = if address.contains(':') {
        format!("[{address}]:{port}")
    } else {
        format!("{address}:{port}")
    };
    let mut args = vec!["s_client", "-connect", &target];
    if host.parse::<IpAddr>().is_err() {
        args.extend(["-servername", host]);
    }
    let reply = run("/usr/bin/openssl", &args, "", TOOL_LIMIT)?;
    let mut certificate = parse_certificate(&reply.text)?;
    let details = run(
        "/usr/bin/openssl",
        &["x509", "-noout", "-text"],
        &reply.text,
        TOOL_LIMIT,
    )?;
    certificate.names = parse_names(&details.text);
    Some(certificate)
}

/// Reads what `openssl s_client` prints. `None` if it got no certificate.
fn parse_certificate(output: &str) -> Option<Certificate> {
    let find = |prefix: &str| {
        output
            .lines()
            .find_map(|line| line.trim_start().strip_prefix(prefix))
            .map(str::trim)
    };
    let issuer = find("issuer=")?.to_string();
    let mut signers = vec![issuer.clone()];
    signers.extend(
        output
            .lines()
            .filter_map(|line| line.trim_start().strip_prefix("i:"))
            .map(Into::into),
    );
    Some(Certificate {
        issuer,
        signers,
        verify_code: find("Verify return code:")
            .and_then(|text| text.split_whitespace().next()?.parse().ok()),
        names: Vec::new(),
    })
}

/// Reads `DNS:example.com, DNS:*.example.com` from `openssl x509 -text`.
fn parse_names(details: &str) -> Vec<String> {
    details
        .lines()
        .flat_map(|line| line.split(','))
        .filter_map(|part| part.trim().strip_prefix("DNS:"))
        .map(str::to_lowercase)
        .collect()
}

/// `/C=US/O=Let's Encrypt/CN=YE2` becomes "Let's Encrypt, YE2".
fn short_issuer(issuer: &str) -> String {
    // Values may hold slashes too, so a part without "=" belongs to the last.
    let mut fields: Vec<(String, String)> = Vec::new();
    for part in issuer.split('/').skip(1) {
        match part.split_once('=') {
            Some((key, value)) => fields.push((key.into(), value.into())),
            None => {
                if let Some((_, value)) = fields.last_mut() {
                    value.push('/');
                    value.push_str(part);
                }
            }
        }
    }
    let find = |key: &str| {
        fields
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.as_str())
    };
    match (find("O"), find("CN")) {
        (Some(organisation), Some(name)) if organisation != name => {
            format!("{organisation}, {name}")
        }
        (Some(name), _) | (None, Some(name)) => name.into(),
        (None, None) => issuer.into(),
    }
}

/// `is_public_site`: a certificate from elsewhere can only mean inspection.
/// Devices and servers of one's own often have such certificates.
fn judge_certificate(
    host: &str,
    certificate: Option<&Certificate>,
    is_public_site: bool,
) -> TlsCheck {
    let Some(certificate) = certificate else {
        return TlsCheck {
            host: host.into(),
            status: "error",
            issuer: None,
            issuer_name: None,
            vendor: None,
            reason: "No certificate received".into(),
        };
    };
    // The firewall itself may be what is being tested.
    let is_own_device = host
        .parse::<IpAddr>()
        .is_ok_and(|address| !is_public_address(address));
    let vendor = certificate
        .signers
        .iter()
        .find_map(|name| issuer_vendor(name))
        .filter(|_| !is_own_device);
    let (status, vendor, reason) = if let Some(vendor) = vendor {
        ("inspected", Some(vendor), format!("Issued by {vendor}"))
    } else if certificate.is_public() && certificate.covers(host) {
        ("clear", None, "Issued by a public authority".into())
    } else if certificate.is_public() {
        let owner = certificate
            .names
            .first()
            .map_or("another site", |name| name);
        let reason = format!("Certificate belongs to {owner}");
        if is_public_site {
            ("inspected", Some(CUSTOM_CA), reason)
        } else {
            ("unverified", None, reason)
        }
    } else if is_public_site {
        let reason = "Not issued by a public authority".into();
        ("inspected", Some(CUSTOM_CA), reason)
    } else {
        let reason = "Private certificate, as devices and local servers use".into();
        ("unverified", None, reason)
    };
    TlsCheck {
        host: host.into(),
        status,
        issuer: Some(certificate.issuer.clone()),
        issuer_name: Some(short_issuer(&certificate.issuer)),
        vendor: vendor.map(Into::into),
        reason,
    }
}

fn check_certificate(host: &str) -> TlsCheck {
    judge_certificate(host, read_certificate(host, host, 443).as_ref(), true)
}

// ---------------------------------------------------------------------------
// Web filters
// ---------------------------------------------------------------------------

struct TestPage {
    label: &'static str,
    url: &'static str,
    /// Words that only the real page has.
    own_words: &'static [&'static str],
}

const TEST_PAGES: [TestPage; 4] = [
    TestPage {
        label: "Baseline",
        url: BASELINE,
        own_words: &["Example Domain"],
    },
    // What macOS itself asks to notice sign-in pages of Wi-Fi networks. Over
    // plain HTTP, so proxies leave their mark in it too.
    TestPage {
        label: "Sign-in page",
        url: "http://captive.apple.com/hotspot-detect.html",
        own_words: &["<BODY>Success</BODY>"],
    },
    // Fortinet's own firewall answers tools like `curl` with a block page.
    TestPage {
        label: "FortiGuard test",
        url: "https://www.fortiguard.com/wftest/26.html",
        own_words: &["Attack ID: 20000009", "This is a test page"],
    },
    TestPage {
        label: "Sophos test",
        url: "http://sophostest.com/malware/index.html",
        own_words: &["SophosTest", "x-amz-cf-id"],
    },
];

#[derive(Debug, Default, PartialEq)]
struct Answer {
    code: u16,
    headers: Vec<(String, String)>,
    body: String,
}

impl Answer {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
}

/// Gets a page, or the exit code of `curl` and `None` if it was out of time.
/// Nothing of it is run or written to disk.
fn fetch(url: &str) -> Result<Answer, Option<i32>> {
    // -q: without the user's settings, -g: no patterns in the address. Block
    // pages come with untrusted certificates; -k reads them all the same. That is
    // safe, as nothing is sent along and certificates are checked separately.
    let args = [
        "-q",
        "-g",
        "-k",
        "-sS",
        "-i",
        "--max-time",
        "5",
        "--proto",
        "=http,https",
        "--suppress-connect-headers",
        url,
    ];
    let reply = run("/usr/bin/curl", &args, "", TOOL_LIMIT).ok_or(None)?;
    parse_answer(&reply.text).ok_or(reply.code)
}

fn parse_answer(text: &str) -> Option<Answer> {
    let mut rest = text;
    loop {
        let (head, body) = rest.split_once("\r\n\r\n")?;
        let mut lines = head.split("\r\n");
        let status_line = lines.next()?;
        if !status_line.starts_with("HTTP/") {
            return None;
        }
        let code: u16 = status_line.split_whitespace().nth(1)?.parse().ok()?;
        // "100 Continue" and the like come before the real answer.
        if (100..200).contains(&code) {
            rest = body;
            continue;
        }
        return Some(Answer {
            code,
            headers: lines
                .filter_map(|line| line.split_once(':'))
                .map(|(name, value)| (name.to_lowercase(), value.trim().into()))
                .collect(),
            body: body.into(),
        });
    }
}

/// Host of an address, in lower case. `None` if it is relative.
fn host_of(url: &str) -> Option<String> {
    let (_, rest) = url.split_once("//")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let host = authority.rsplit('@').next()?;
    let host = match host.strip_prefix('[') {
        Some(address) => address.split(']').next()?,
        None => host.split(':').next()?,
    };
    (!host.is_empty()).then(|| host.to_lowercase())
}

/// Whether both belong to one site, such as example.com and www.example.com.
fn is_same_site(a: &str, b: &str) -> bool {
    a == b || a.ends_with(&format!(".{b}")) || b.ends_with(&format!(".{a}"))
}

/// Decides who answered. `is_real`: the certificate proves that it was the site.
fn judge_answer(label: &str, url: &str, answer: &Answer, is_real: bool, own: &[&str]) -> WebCheck {
    let host = host_of(url).unwrap_or_default();
    let location = answer.header("location").map(str::to_string);
    let result = |status, vendor: Option<&str>, reason: String| WebCheck {
        label: label.into(),
        url: url.into(),
        status,
        http_code: Some(answer.code),
        location: location.clone(),
        vendor: vendor.map(Into::into),
        reason,
    };

    // Proxies sign what they pass on, blocked or not.
    let via = answer.header("via").unwrap_or_default();
    let proxy = page_vendor(via, "").filter(|_| !is_real);

    let has_own_words = own.iter().any(|word| {
        answer.body.contains(word) || answer.headers.iter().any(|(name, _)| name == word)
    });
    if is_real || has_own_words {
        return match proxy {
            Some(vendor) => result("clear", Some(vendor), format!("Passed on by {vendor}")),
            None => result("clear", None, "The site itself answered".into()),
        };
    }

    // The site may talk about its owner, unless it is one of the test pages,
    // whose real answers are known.
    let except = if own.is_empty() { host.as_str() } else { "" };

    if let Some(target) = location.as_deref().and_then(host_of) {
        if !is_same_site(&target, &host) {
            let is_local = target
                .parse::<IpAddr>()
                .is_ok_and(|address| !is_public_address(address));
            let vendor = page_vendor(location.as_deref().unwrap_or_default(), except).or(proxy);
            let reason = format!("Redirected to {target}");
            if vendor.is_some() || is_local || !own.is_empty() {
                return result("filtered", vendor, reason);
            }
            return result("clear", None, reason);
        }
    }

    let body = answer.body.to_lowercase();
    let says_blocked = BLOCK_WORDS.iter().any(|words| body.contains(words));
    if says_blocked || matches!(answer.code, 403 | 451) {
        let headers: String = answer
            .headers
            .iter()
            .filter(|(name, _)| name == "server" || name == "via" || name.starts_with("x-"))
            .map(|(name, value)| format!("{name}: {value}\n"))
            .collect();
        let vendor = page_vendor(&headers, except)
            .or_else(|| page_vendor(&body, except))
            .or_else(|| {
                let (_, vendor) = PHRASES.iter().find(|(words, _)| body.contains(words))?;
                Some(*vendor)
            });
        if let Some(vendor) = vendor {
            return result("filtered", Some(vendor), format!("Block page of {vendor}"));
        }
        if says_blocked {
            return result("filtered", None, "Block page without a name".into());
        }
        if answer.code == 451 {
            return result("filtered", None, "Blocked for legal reasons".into());
        }
        if own.is_empty() {
            let reason = "Refused, maybe by the site itself".into();
            return result("clear", proxy, reason);
        }
    }
    if !own.is_empty() {
        return result("filtered", proxy, "Something else answered".into());
    }
    match proxy {
        Some(vendor) => result("clear", Some(vendor), format!("Passed on by {vendor}")),
        None => result("clear", None, "No sign of a block page".into()),
    }
}

/// What went wrong, by the exit code of `curl`.
fn explain_exit(code: Option<i32>) -> &'static str {
    match code {
        Some(6) => "Name not found",
        Some(7) => "Connection refused",
        Some(28) | None => "No answer in time",
        Some(35 | 52 | 55 | 56) => "Connection cut off",
        _ => "No web server answered",
    }
}

fn check_page(label: &str, url: &str, tls: Option<&TlsCheck>, own: &[&str]) -> WebCheck {
    match fetch(url) {
        Ok(answer) => {
            let is_real = tls.is_some_and(|tls| tls.status == "clear");
            let mut check = judge_answer(label, url, &answer, is_real, own);
            // A block page without a name, sent with a certificate that has one.
            if check.status == "filtered" && check.vendor.is_none() {
                check.vendor = tls
                    .and_then(|tls| tls.vendor.clone())
                    .filter(|vendor| vendor != CUSTOM_CA);
            }
            check
        }
        Err(code) => WebCheck {
            label: label.into(),
            url: url.into(),
            status: "error",
            http_code: None,
            location: None,
            vendor: None,
            reason: explain_exit(code).into(),
        },
    }
}

fn check_test_page(page: &TestPage) -> WebCheck {
    let host = host_of(page.url).unwrap_or_default();
    let tls = page
        .url
        .starts_with("https")
        .then(|| check_certificate(&host));
    check_page(page.label, page.url, tls.as_ref(), page.own_words)
}

/// No answer means blocked only if other sites do answer.
fn mark_blocked(checks: &mut [WebCheck]) {
    let is_online = checks
        .iter()
        .any(|check| check.url == BASELINE && check.http_code.is_some());
    if is_online {
        for check in checks.iter_mut().filter(|check| check.status == "error") {
            check.status = "blocked";
        }
    }
}

// ---------------------------------------------------------------------------
// DNS
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, PartialEq)]
struct DnsAnswer {
    addresses: Vec<Ipv4Addr>,
    /// Other names on the way there.
    aliases: Vec<String>,
    server: Option<String>,
}

fn is_public_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => {
            !(v4.is_private() || v4.is_loopback() || v4.is_unspecified() || v4.is_link_local())
        }
        IpAddr::V6(v6) => {
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_unique_local()
                || v6.is_unicast_link_local())
        }
    }
}

fn ask_local_dns(domain: &str) -> Option<DnsAnswer> {
    let args = ["+time=2", "+tries=1", "-t", "A", "-q", domain];
    let reply = run("/usr/bin/dig", &args, "", TOOL_LIMIT)?;
    parse_dig(&reply.text)
}

/// Reads what `dig` prints. `None` if no server answered.
fn parse_dig(output: &str) -> Option<DnsAnswer> {
    if !output.contains("status:") {
        return None;
    }
    let mut answer = DnsAnswer {
        server: output
            .lines()
            .find_map(|line| line.strip_prefix(";; SERVER: "))
            .and_then(|text| text.split('#').next())
            .map(Into::into),
        ..Default::default()
    };
    for line in output.lines().filter(|line| !line.starts_with(';')) {
        let words: Vec<_> = line.split_whitespace().collect();
        match words[..] {
            [_, _, "IN", "A", address] => answer.addresses.extend(address.parse::<Ipv4Addr>()),
            [_, _, "IN", "CNAME", alias] => answer.aliases.push(alias.to_lowercase()),
            _ => {}
        }
    }
    Some(answer)
}

/// Asks Cloudflare over HTTPS, where nothing on the way can change the answer.
fn ask_doh(domain: &str) -> Option<DnsAnswer> {
    let url = format!("https://1.1.1.1/dns-query?name={domain}&type=A");
    let args = [
        "-q",
        "-g",
        "-sS",
        "--max-time",
        "4",
        "-H",
        "accept: application/dns-json",
        &url,
    ];
    parse_doh(&run("/usr/bin/curl", &args, "", TOOL_LIMIT)?.text)
}

fn parse_doh(json: &str) -> Option<DnsAnswer> {
    let json: serde_json::Value = serde_json::from_str(json).ok()?;
    json.get("Status")?;
    let mut answer = DnsAnswer::default();
    for record in json["Answer"].as_array().into_iter().flatten() {
        let data = record["data"].as_str().unwrap_or_default();
        match record["type"].as_u64() {
            Some(1) => answer.addresses.extend(data.parse::<Ipv4Addr>()),
            Some(5) => answer.aliases.push(data.to_lowercase()),
            _ => {}
        }
    }
    Some(answer)
}

fn compare_answers(
    domain: &str,
    local: Option<&DnsAnswer>,
    doh: Option<&DnsAnswer>,
) -> DnsComparison {
    let list = |answer: Option<&DnsAnswer>| {
        answer
            .map(|answer| answer.addresses.iter().map(Ipv4Addr::to_string).collect())
            .unwrap_or_default()
    };
    let result = |status, vendor: Option<&str>, reason: &str| DnsComparison {
        domain: domain.into(),
        status,
        server: local.and_then(|answer| answer.server.clone()),
        local_answers: list(local),
        doh_answers: list(doh),
        vendor: vendor.map(Into::into),
        reason: reason.into(),
    };

    let Some(local) = local else {
        return result("error", None, "Your DNS server didn't answer");
    };
    let is_public = |address: &Ipv4Addr| is_public_address(IpAddr::V4(*address));
    let vendor = local
        .addresses
        .iter()
        .find_map(|address| sinkhole_vendor(*address))
        .or_else(|| {
            let known: &[String] = doh.map_or(&[], |doh| &doh.aliases);
            let new: Vec<_> = local
                .aliases
                .iter()
                .filter(|name| !known.contains(name))
                .cloned()
                .collect();
            page_vendor(&new.join(" "), domain)
        });

    let Some(doh) = doh else {
        let is_nowhere = !local.addresses.is_empty()
            && local
                .addresses
                .iter()
                .all(|address| address.is_unspecified() || address.is_loopback());
        return if vendor.is_some() || is_nowhere {
            result("filtered", vendor, "Leads to a block address")
        } else {
            result("error", None, "1.1.1.1 couldn't be asked to compare")
        };
    };
    let is_shared = local
        .addresses
        .iter()
        .any(|address| doh.addresses.contains(address));
    match (local.addresses.is_empty(), doh.addresses.is_empty()) {
        _ if is_shared => result("clear", None, "Same answer"),
        _ if vendor.is_some() => result("filtered", vendor, "Leads to a block address"),
        (true, true) => result("clear", None, "Neither knows an address"),
        (true, false) => result("filtered", None, "Your DNS hides this name"),
        (false, _) if !local.addresses.iter().any(is_public) => {
            if doh.addresses.iter().any(is_public) {
                result("filtered", None, "Leads to a private address")
            } else {
                result("clear", None, "Only your own network knows this name")
            }
        }
        (false, _) => result("differs", None, "Other addresses"),
    }
}

fn compare_dns(domain: &str) -> DnsComparison {
    let (local, doh) = thread::scope(|scope| {
        let local = scope.spawn(|| ask_local_dns(domain));
        (local.join().ok().flatten(), ask_doh(domain))
    });
    let check = compare_answers(domain, local.as_ref(), doh.as_ref());
    if check.status == "differs" {
        settle_difference(check)
    } else {
        check
    }
}

/// Large sites have servers all over the world, so other addresses are normal.
/// Whether they are real shows in the certificates.
fn settle_difference(check: DnsComparison) -> DnsComparison {
    let is_real = |addresses: &[String]| {
        addresses.first().is_some_and(|address| {
            read_certificate(address, &check.domain, 443)
                .is_some_and(|found| found.is_public() && found.covers(&check.domain))
        })
    };
    let (local, doh) = thread::scope(|scope| {
        let local = scope.spawn(|| is_real(&check.local_answers));
        let doh = is_real(&check.doh_answers);
        (local.join().unwrap_or_default(), doh)
    });
    let (status, reason) = match (local, doh) {
        (true, _) => ("clear", "Other servers of the same site"),
        (false, true) => ("filtered", "Leads to a server that isn't the site"),
        // Nothing to go by, such as without HTTPS or if all of it is inspected.
        (false, false) => (
            "differs",
            "Other addresses, maybe other servers of the site",
        ),
    };
    DnsComparison {
        status,
        reason: reason.into(),
        ..check
    }
}

/// Reads the servers from `scutil --dns`, each once.
fn parse_dns_servers(output: &str) -> Vec<String> {
    let mut servers: Vec<String> = Vec::new();
    for line in output.lines() {
        let Some((key, server)) = line.split_once(" : ") else {
            continue;
        };
        if key.trim_start().starts_with("nameserver[") && !servers.iter().any(|s| s == server) {
            servers.push(server.trim().into());
        }
    }
    servers
}

fn check_dns() -> DnsReport {
    thread::scope(|scope| {
        let comparisons = DNS_HOSTS.map(|domain| scope.spawn(move || compare_dns(domain)));
        DnsReport {
            servers: run("/usr/sbin/scutil", &["--dns"], "", TOOL_LIMIT)
                .map(|reply| parse_dns_servers(&reply.text))
                .unwrap_or_default(),
            comparisons: comparisons
                .into_iter()
                .filter_map(|check| check.join().ok())
                .collect(),
        }
    })
}

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

struct Port {
    number: u16,
    protocol: &'static str,
    label: &'static str,
    /// Servers known to answer there. Two, in case one of them is down or blocked.
    targets: [&'static str; 2],
}

impl Port {
    const fn tcp(number: u16, label: &'static str, targets: [&'static str; 2]) -> Self {
        Self {
            number,
            protocol: "TCP",
            label,
            targets,
        }
    }

    const fn udp(number: u16, label: &'static str) -> Self {
        Self {
            number,
            protocol: "UDP",
            label,
            targets: ["1.1.1.1", "8.8.8.8"],
        }
    }
}

/// Asks for the address of example.com.
const DNS_QUERY: &[u8] = b"\x68\x69\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00\
\x07example\x03com\x00\x00\x01\x00\x01";

/// The start of a QUIC connection in a version that doesn't exist. Servers answer
/// with the versions they speak (RFC 9000, section 6). Has to be this long.
fn quic_hello() -> Vec<u8> {
    let mut packet = vec![0xc0, 0x1a, 0x2a, 0x3a, 0x4a];
    packet.extend(*b"\x08histone1\x08histone2");
    packet.resize(1200, 0);
    packet
}

/// How long it takes to connect. Looking up the name doesn't count, but can hang,
/// so it happens elsewhere.
fn connect(host: &str, port: u16) -> Option<Duration> {
    let (sender, receiver) = mpsc::channel();
    let target = (host.to_string(), port);
    thread::spawn(move || {
        let addresses: Vec<SocketAddr> = target
            .to_socket_addrs()
            .map(Iterator::collect)
            .unwrap_or_default();
        let _ = sender.send(addresses);
    });
    let addresses = receiver.recv_timeout(PORT_LIMIT).ok()?;
    // Names can have old and new addresses, and only one kind may work here.
    let v4 = addresses.iter().find(|address| address.is_ipv4());
    let v6 = addresses.iter().find(|address| address.is_ipv6());
    v4.into_iter().chain(v6).find_map(|address| {
        let start = Instant::now();
        TcpStream::connect_timeout(address, PORT_LIMIT).ok()?;
        Some(start.elapsed())
    })
}

/// How long a server takes to answer a packet. Packets get lost, so it is sent
/// twice.
fn ask_udp(host: &str, port: u16, packet: &[u8], is_answer: fn(&[u8]) -> bool) -> Option<Duration> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect((host, port)).ok()?;
    socket.set_read_timeout(Some(PORT_LIMIT / 2)).ok()?;
    let mut buffer = [0; 1500];
    (0..2).find_map(|_| {
        let start = Instant::now();
        socket.send(packet).ok()?;
        let length = socket.recv(&mut buffer).ok()?;
        is_answer(&buffer[..length]).then(|| start.elapsed())
    })
}

/// Whether packets to a UDP port leave the local network. VPN servers don't answer
/// strangers, but routers on the way there report packets that travelled far
/// enough, if there is anything to report.
fn leaves_network(port: u16) -> bool {
    let port = port.to_string();
    let args = [
        "-n", "-P", "udp", "-e", "-p", &port, "-q", "1", "-w", "1", "-m", "6", "1.1.1.1",
    ];
    run("/usr/sbin/traceroute", &args, "", TOOL_LIMIT)
        .is_some_and(|reply| has_outside_hop(&reply.text))
}

fn has_outside_hop(output: &str) -> bool {
    output
        .lines()
        .filter_map(|line| line.split_whitespace().nth(1)?.parse::<IpAddr>().ok())
        .any(is_public_address)
}

fn check_port(port: &Port) -> PortCheck {
    let test = |host: &str| match (port.protocol, port.number) {
        ("TCP", number) => connect(host, number),
        (_, 53) => ask_udp(host, 53, DNS_QUERY, |answer| answer.starts_with(b"hi")),
        (_, number) => ask_udp(host, number, &quic_hello(), |answer| {
            answer.len() > 5 && answer[0] & 0x80 != 0 && answer[1..5] == [0; 4]
        }),
    };
    let is_vpn = matches!(port.number, 1194 | 51820);
    let (status, latency) = if is_vpn {
        // The other port tells whether routers report anything at all.
        let (passes, others_pass) = thread::scope(|scope| {
            let others = scope.spawn(|| leaves_network(443));
            (leaves_network(port.number), others.join().unwrap_or(false))
        });
        let status = match (passes, others_pass) {
            (true, _) => "open",
            (false, true) => "blocked",
            (false, false) => "unknown",
        };
        (status, None)
    } else {
        let fastest = thread::scope(|scope| {
            let tests = port.targets.map(|host| scope.spawn(move || test(host)));
            tests
                .into_iter()
                .filter_map(|test| test.join().ok().flatten())
                .min()
        });
        let status = if fastest.is_some() { "open" } else { "blocked" };
        (status, fastest.map(milliseconds))
    };
    PortCheck {
        port: port.number,
        protocol: port.protocol,
        label: port.label,
        status,
        latency_ms: latency,
    }
}

/// If nothing at all answers, the connection is down, and no port can be blamed.
fn excuse_ports(ports: &mut [PortCheck], has_page: bool) {
    if !has_page && ports.iter().all(|port| port.status != "open") {
        for port in ports {
            port.status = "unknown";
        }
    }
}

// ---------------------------------------------------------------------------
// Gateway and proxy
// ---------------------------------------------------------------------------

/// Finds `key: value` in the output of `route`, or `key : value` in `scutil`.
fn value_of<'a>(output: &'a str, key: &str) -> Option<&'a str> {
    output.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        (name.trim() == key).then_some(value.trim())
    })
}

fn ping(address: &str) -> Option<Ping> {
    let args = ["-c", "3", "-W", "1000", address];
    parse_ping(&run("/sbin/ping", &args, "", TOOL_LIMIT)?.text)
}

fn parse_ping(output: &str) -> Option<Ping> {
    let loss = output
        .split(',')
        .find_map(|part| part.trim().split_once("% packet loss"))?
        .0;
    Some(Ping {
        average_ms: output
            .lines()
            .find_map(|line| line.strip_prefix("round-trip "))
            .and_then(|line| line.split(" = ").nth(1)?.split('/').nth(1)?.parse().ok()),
        loss_percent: loss.parse().ok()?,
    })
}

/// Reads `networksetup -listallhardwareports`.
fn parse_port_name(output: &str, interface: &str) -> Option<String> {
    let mut name = None;
    for line in output.lines() {
        if let Some(found) = line.strip_prefix("Hardware Port: ") {
            name = Some(found);
        } else if line.strip_prefix("Device: ") == Some(interface) {
            return name.map(Into::into);
        }
    }
    None
}

fn check_gateway() -> GatewayHealth {
    thread::scope(|scope| {
        let internet = scope.spawn(|| ping("1.1.1.1"));
        let route = run("/sbin/route", &["-n", "get", "default"], "", TOOL_LIMIT)
            .map(|reply| reply.text)
            .unwrap_or_default();
        let interface = value_of(&route, "interface").map(str::to_string);
        // VPNs have no gateway but a link.
        let gateway = value_of(&route, "gateway").map(str::to_string);
        GatewayHealth {
            interface_name: interface.as_deref().and_then(|interface| {
                let args = ["-listallhardwareports"];
                let ports = run("/usr/sbin/networksetup", &args, "", TOOL_LIMIT)?;
                parse_port_name(&ports.text, interface)
            }),
            gateway_ping: gateway
                .as_deref()
                .filter(|gateway| gateway.parse::<IpAddr>().is_ok())
                .and_then(ping),
            interface,
            gateway,
            internet_ping: internet.join().ok().flatten(),
        }
    })
}

fn read_proxy() -> SystemProxy {
    run("/usr/sbin/scutil", &["--proxy"], "", TOOL_LIMIT)
        .map(|reply| parse_proxy(&reply.text))
        .unwrap_or_default()
}

/// Reads `scutil --proxy`, with lines such as `  HTTPEnable : 1`.
fn parse_proxy(output: &str) -> SystemProxy {
    let is_on = |key: &str| value_of(output, key) == Some("1");
    let server = |kind: &str| {
        let host = value_of(output, &format!("{kind}Proxy"))
            .filter(|_| is_on(&format!("{kind}Enable")))?;
        Some(match value_of(output, &format!("{kind}Port")) {
            Some(port) => format!("{host}:{port}"),
            None => host.into(),
        })
    };
    let mut proxy = SystemProxy {
        enabled: false,
        pac_url: value_of(output, "ProxyAutoConfigURLString")
            .filter(|_| is_on("ProxyAutoConfigEnable"))
            .map(Into::into),
        http_proxy: server("HTTP"),
        https_proxy: server("HTTPS"),
        socks_proxy: server("SOCKS"),
    };
    proxy.enabled = [
        &proxy.pac_url,
        &proxy.http_proxy,
        &proxy.https_proxy,
        &proxy.socks_proxy,
    ]
    .into_iter()
    .any(Option::is_some);
    proxy
}

// ---------------------------------------------------------------------------
// A target of the user's choice
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq)]
struct Target {
    host: String,
    port: u16,
    is_secure: bool,
    url: String,
}

/// Accepts "example.com", "example.com:8443" and full addresses. The host goes to
/// command line tools, so only what a host can consist of gets through.
fn parse_target(text: &str, port: Option<u16>) -> Result<Target, String> {
    let text = text.trim();
    let (scheme, rest) = match text.split_once("://") {
        Some((scheme, rest)) => (Some(scheme.to_lowercase()), rest),
        None => (None, text),
    };
    if !matches!(scheme.as_deref(), None | Some("http" | "https")) {
        return Err("Only http and https addresses can be tested".into());
    }
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, path) = rest.split_at(end);
    let (host, own_port) = match authority.strip_prefix('[') {
        Some(rest) => {
            let (address, rest) = rest.split_once(']').unwrap_or((rest, ""));
            (address, rest.strip_prefix(':'))
        }
        None => match authority.split_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (authority, None),
        },
    };
    let own_port = own_port
        .map(|port| port.parse::<u16>().map_err(|_| "That port doesn't exist"))
        .transpose()?;

    let host = host.trim_end_matches('.').to_lowercase();
    let is_name = !host.is_empty()
        && host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        });
    let is_v6 = host.parse::<std::net::Ipv6Addr>().is_ok();
    if !is_name && !is_v6 {
        return Err("Enter a domain or address, such as example.com".into());
    }
    if path.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("Addresses can't contain spaces".into());
    }

    let port = port
        .or(own_port)
        .unwrap_or(if scheme.as_deref() == Some("http") {
            80
        } else {
            443
        });
    if port == 0 {
        return Err("That port doesn't exist".into());
    }
    let is_secure = match scheme.as_deref() {
        Some(scheme) => scheme == "https",
        None => matches!(port, 443 | 8443),
    };
    let scheme = if is_secure { "https" } else { "http" };
    let shown_host = if is_v6 {
        format!("[{host}]")
    } else {
        host.clone()
    };
    let shown_port = match (is_secure, port) {
        (true, 443) | (false, 80) => String::new(),
        _ => format!(":{port}"),
    };
    Ok(Target {
        url: format!("{scheme}://{shown_host}{shown_port}{path}"),
        host,
        port,
        is_secure,
    })
}

fn probe_target(target: Target) -> CustomProbeResult {
    let Target {
        host,
        port,
        is_secure,
        url,
    } = target;
    let is_address = host.parse::<IpAddr>().is_ok();
    let (dns, certificate, latency) = thread::scope(|scope| {
        let dns = (!is_address).then(|| scope.spawn(|| compare_dns(&host)));
        let certificate = is_secure.then(|| scope.spawn(|| read_certificate(&host, &host, port)));
        let latency = connect(&host, port);
        (
            dns.and_then(|check| check.join().ok()),
            certificate.map(|check| check.join().ok().flatten()),
            latency,
        )
    });
    // Sites that 1.1.1.1 knows are public, so they should have such certificates.
    let is_self_signed = certificate
        .as_ref()
        .and_then(Option::as_ref)
        .is_some_and(|certificate| certificate.verify_code == Some(18));
    let is_public_site = !is_self_signed
        && dns
            .as_ref()
            .is_some_and(|check| !check.doh_answers.is_empty());
    let tls = certificate
        .map(|certificate| judge_certificate(&host, certificate.as_ref(), is_public_site));
    let web = check_page("Page", &url, tls.as_ref(), &[]);

    let mut signals: Vec<DetectedGuard> = tls
        .as_ref()
        .and_then(tls_signal)
        .into_iter()
        .chain(web_signal(&web))
        .chain(dns.as_ref().and_then(dns_signal))
        .collect();
    CustomProbeResult {
        detected_guards: list_guards(&mut signals),
        guard_signals: signals,
        reachable: latency.is_some(),
        latency_ms: latency.map(milliseconds),
        host,
        port,
        url,
        dns,
        tls,
        web,
    }
}

// ---------------------------------------------------------------------------
// Everything at once
// ---------------------------------------------------------------------------

fn run_full_probe() -> FullProbeReport {
    let mut report = thread::scope(|scope| {
        let tls = TLS_HOSTS.map(|host| scope.spawn(move || check_certificate(host)));
        let web = TEST_PAGES
            .each_ref()
            .map(|page| scope.spawn(|| check_test_page(page)));
        let ports = PORTS
            .each_ref()
            .map(|port| scope.spawn(|| check_port(port)));
        let dns = scope.spawn(check_dns);
        let gateway = scope.spawn(check_gateway);
        FullProbeReport {
            system_proxy: read_proxy(),
            tls: tls
                .into_iter()
                .filter_map(|check| check.join().ok())
                .collect(),
            web: web
                .into_iter()
                .filter_map(|check| check.join().ok())
                .collect(),
            ports: ports
                .into_iter()
                .filter_map(|check| check.join().ok())
                .collect(),
            dns: dns.join().unwrap_or(DnsReport {
                servers: Vec::new(),
                comparisons: Vec::new(),
            }),
            gateway: gateway.join().unwrap_or_default(),
            detected_guards: Vec::new(),
            guard_signals: Vec::new(),
            finished_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |time| time.as_millis() as u64),
        }
    });
    mark_blocked(&mut report.web);
    let has_page = report.web.iter().any(|check| check.http_code.is_some());
    excuse_ports(&mut report.ports, has_page);
    report.guard_signals = find_signals(&report);
    report.detected_guards = list_guards(&mut report.guard_signals);
    report
}

fn find_signals(report: &FullProbeReport) -> Vec<DetectedGuard> {
    let proxies = [
        &report.system_proxy.pac_url,
        &report.system_proxy.http_proxy,
        &report.system_proxy.https_proxy,
        &report.system_proxy.socks_proxy,
    ];
    let servers: BTreeSet<_> = report.dns.servers.iter().collect();
    report
        .tls
        .iter()
        .filter_map(tls_signal)
        .chain(report.web.iter().filter_map(web_signal))
        .chain(report.dns.comparisons.iter().filter_map(dns_signal))
        .chain(servers.into_iter().filter_map(|server| {
            Some(DetectedGuard {
                guard: dns_server_vendor(server)?.into(),
                signal: format!("DNS server {server}"),
            })
        }))
        .chain(proxies.into_iter().flatten().filter_map(|proxy| {
            Some(DetectedGuard {
                guard: page_vendor(proxy, "")?.into(),
                signal: format!("System proxy {proxy}"),
            })
        }))
        .collect()
}

// ---------------------------------------------------------------------------
// Commands. Both take seconds, so they stay off the main thread.
// ---------------------------------------------------------------------------

#[tauri::command(async)]
pub fn network_run_full_probe() -> Result<FullProbeReport, String> {
    Ok(run_full_probe())
}

#[tauri::command(async)]
pub fn network_probe_custom(
    target: String,
    port: Option<u16>,
) -> Result<CustomProbeResult, String> {
    Ok(probe_target(parse_target(&target, port)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    const CLEAN: &str = "depth=2 C = US\nCONNECTED(00000003)\n---\nCertificate chain\n \
0 s:/CN=github.com\n   i:/C=US/O=Let's Encrypt/CN=YE2\n 1 s:/C=US/O=Let's Encrypt/CN=YE2\n   \
i:/C=US/O=ISRG/CN=Root YE\n---\nsubject=/CN=github.com\n\nissuer=/C=US/O=Let's Encrypt/CN=YE2\n\n---\n    \
Verify return code: 0 (ok)\n---\n";

    fn certificate(issuer: &str, verify_code: u32, name: &str) -> Certificate {
        Certificate {
            issuer: issuer.into(),
            signers: vec![issuer.into()],
            verify_code: Some(verify_code),
            names: vec![name.into()],
        }
    }

    fn judge(issuer: &str, verify_code: u32) -> TlsCheck {
        let certificate = certificate(issuer, verify_code, "example.com");
        judge_certificate("example.com", Some(&certificate), true)
    }

    fn answer(text: &str) -> Answer {
        parse_answer(&text.replace('\n', "\r\n")).expect(text)
    }

    /// Of a page that isn't proven to come from the site.
    fn judge_page(text: &str) -> WebCheck {
        judge_answer("Page", "http://shop.test/", &answer(text), false, &[])
    }

    #[test]
    fn reads_a_certificate() {
        let found = parse_certificate(CLEAN).unwrap();
        assert_eq!(found.issuer, "/C=US/O=Let's Encrypt/CN=YE2");
        assert_eq!(found.signers.len(), 3);
        assert_eq!(found.verify_code, Some(0));
        assert_eq!(parse_certificate("connect: Operation timed out\n"), None);
        assert_eq!(
            parse_names(
                "  X509v3 Subject Alternative Name:\n   DNS:github.com, DNS:*.GitHub.com\n"
            ),
            ["github.com", "*.github.com"]
        );
    }

    #[test]
    fn shortens_issuers() {
        assert_eq!(
            short_issuer("/C=US/O=Let's Encrypt/CN=YE2"),
            "Let's Encrypt, YE2"
        );
        assert_eq!(
            short_issuer("/O=A/B Networks/CN=Root"),
            "A/B Networks, Root"
        );
        assert_eq!(short_issuer("/CN=Sophos SSL CA_x1"), "Sophos SSL CA_x1");
        assert_eq!(short_issuer("something else"), "something else");
    }

    #[test]
    fn certificates_cover_their_names() {
        let wildcard = certificate("", 0, "*.example.com");
        assert!(wildcard.covers("www.Example.com"));
        assert!(!wildcard.covers("example.com") && !wildcard.covers("a.b.example.com"));
        assert!(certificate("", 0, "example.com").covers("example.com"));
    }

    #[test]
    fn names_the_guard_that_signed() {
        for (issuer, vendor) in [
            (
                "/C=US/O=Fortinet/OU=Certificate Authority/CN=FG100F",
                "Fortinet",
            ),
            ("/C=GB/O=Sophos/CN=Sophos SSL CA_abc", "Sophos"),
            ("/O=Cyberoam/CN=Cyberoam SSL CA", "Sophos"),
            ("/O=Palo Alto Networks/CN=fw", "Palo Alto"),
            ("/O=Zscaler Inc./CN=Zscaler Intermediate Root CA", "Zscaler"),
            ("/O=Cisco/CN=Cisco Umbrella Root CA", "Cisco Umbrella"),
            ("/O=OpenDNS/CN=x", "Cisco Umbrella"),
            (
                "/O=SonicWall Inc./CN=SonicWall Firewall DPI-SSL",
                "SonicWall",
            ),
            ("/CN=*.securly.com", "Securly"),
            ("/O=Lightspeed Systems/CN=Lightspeed Root", "Lightspeed"),
            ("/CN=Smoothwall-default-root", "Smoothwall"),
            ("/O=Barracuda Networks/CN=x", "Barracuda"),
            ("/CN=ContentKeeper Appliance", "ContentKeeper"),
            ("/O=Linewize/CN=x", "Linewize"),
            ("/O=iBoss Network Security/CN=x", "iBoss"),
        ] {
            let check = judge(issuer, 19);
            assert_eq!(check.status, "inspected", "{issuer}");
            assert_eq!(check.vendor.as_deref(), Some(vendor), "{issuer}");
        }
        // The guard can also be further up the chain.
        let mut chain = certificate("/O=School/CN=Proxy", 19, "example.com");
        chain.signers.push("/O=Fortinet/CN=Root".into());
        let check = judge_certificate("example.com", Some(&chain), true);
        assert_eq!(check.vendor.as_deref(), Some("Fortinet"));
    }

    #[test]
    fn public_certificates_are_clear() {
        // Whoever it is, as long as macOS trusts it from the start.
        assert_eq!(
            judge("/O=SSL Corporation/CN=Cloudflare TLS", 0).status,
            "clear"
        );
        assert_eq!(judge("/O=An Authority of 2030/CN=x", 0).status, "clear");
        // A chain with a gap, but a known name.
        assert_eq!(judge("/O=DigiCert Inc/CN=x", 21).status, "clear");
    }

    #[test]
    fn other_certificates_depend_on_the_site() {
        let check = judge("/O=Springfield School/CN=Proxy", 19);
        assert_eq!(
            (check.status, check.vendor.as_deref()),
            ("inspected", Some(CUSTOM_CA))
        );
        let foreign = certificate("/O=DigiCert Inc/CN=x", 0, "portal.hotel.test");
        assert_eq!(
            judge_certificate("example.com", Some(&foreign), true).status,
            "inspected"
        );

        let own = certificate("/CN=nas", 18, "nas.local");
        assert_eq!(
            judge_certificate("nas.local", Some(&own), false).status,
            "unverified"
        );
        let firewall = certificate("/O=Fortinet/CN=FG", 19, "FG");
        assert_eq!(
            judge_certificate("192.168.1.99", Some(&firewall), false).status,
            "unverified"
        );
        assert_eq!(judge_certificate("example.com", None, true).status, "error");
    }

    #[test]
    fn reads_answers() {
        let found =
            answer("HTTP/1.1 100 Continue\n\nHTTP/2 302 \nLocation: http://a.test/\n\nbody");
        assert_eq!(found.code, 302);
        assert_eq!(found.header("location"), Some("http://a.test/"));
        assert_eq!(found.body, "body");
        assert_eq!(parse_answer(""), None);
        assert_eq!(parse_answer("SSH-2.0-x\r\n\r\n"), None);
    }

    #[test]
    fn recognises_block_pages() {
        for (page, vendor) in [
            (
                "HTTP/1.1 403 Forbidden\n\n<title>Web Page Blocked</title> FortiGuard",
                "Fortinet",
            ),
            (
                "HTTP/1.1 200 OK\n\nWeb Page Blocked: violation of your Internet usage policy",
                "Fortinet",
            ),
            (
                "HTTP/1.1 403 Forbidden\n\nAccess to this web site is blocked",
                "Sophos",
            ),
            (
                "HTTP/1.1 503 x\nServer: xgfirewall\n\nThis site is blocked",
                "Sophos",
            ),
            ("HTTP/1.1 403 x\nServer: OpenDNS IBS\n\n", "Cisco Umbrella"),
            (
                "HTTP/1.1 503 x\n\nWeb Page Blocked. Palo Alto Networks",
                "Palo Alto",
            ),
            ("HTTP/1.1 403 x\nServer: Zscaler/6.2\n\n", "Zscaler"),
            (
                "HTTP/1.1 403 x\n\nBlocked by the Content Filtering Service",
                "SonicWall",
            ),
            (
                "HTTP/1.1 302 Found\nLocation: https://block.opendns.com/?url=x\n\n",
                "Cisco Umbrella",
            ),
            (
                "HTTP/1.1 302 Found\nLocation: https://www.securly.com/blocked\n\n",
                "Securly",
            ),
            (
                "HTTP/1.1 303 x\nLocation: http://10.0.0.1:1000/fgtauth?0a\n\n",
                "Fortinet",
            ),
        ] {
            let check = judge_page(page);
            assert_eq!(check.status, "filtered", "{page}");
            assert_eq!(check.vendor.as_deref(), Some(vendor), "{page}");
        }
        // Two vendors use these words, so none is named.
        let check = judge_page("HTTP/1.1 403 x\n\nWeb Page Blocked");
        assert_eq!((check.status, check.vendor), ("filtered", None));
        let check = judge_page("HTTP/1.1 302 x\nLocation: http://192.168.1.1/login\n\n");
        assert_eq!((check.status, check.vendor), ("filtered", None));
    }

    #[test]
    fn notices_proxies_that_let_pages_through() {
        let check = judge_page("HTTP/1.1 200 OK\nVia: 1.1 sophos.http.proxy:3128\n\nWelcome");
        assert_eq!(
            (check.status, check.vendor.as_deref()),
            ("clear", Some("Sophos"))
        );
    }

    #[test]
    fn ordinary_pages_are_clear() {
        for page in [
            "HTTP/1.1 200 OK\n\nWe compare Sophos, Fortinet and umbrellas",
            "HTTP/1.1 403 Forbidden\n\nForbidden",
            "HTTP/1.1 301 x\nLocation: https://www.shop.test/\n\n",
            "HTTP/1.1 301 x\nLocation: https://elsewhere.test/\n\n",
            "HTTP/1.1 301 x\nLocation: /home\n\n",
            // Pictures are long runs of letters.
            "HTTP/1.1 403 x\n\ndata:image/png;base64,AAsophosAAiboss",
        ] {
            let check = judge_page(page);
            assert_eq!((check.status, check.vendor), ("clear", None), "{page}");
        }
        // Vendors may use their own name.
        let own = answer("HTTP/1.1 403 x\n\nAccess denied by Sophos");
        let check = judge_answer("Page", "http://www.sophos.com/", &own, false, &[]);
        assert_eq!(check.vendor, None);
    }

    #[test]
    fn vendors_test_pages_are_not_mistaken_for_block_pages() {
        let page = answer("HTTP/2 500 \n\nWeb Page Blocked! FortiGuard Attack ID: 20000009");
        let url = "https://www.fortiguard.com/wftest/26.html";
        // Proven by the certificate, and by its own words where that is missing.
        assert_eq!(judge_answer("Test", url, &page, true, &[]).status, "clear");
        let own = ["Attack ID: 20000009"];
        assert_eq!(
            judge_answer("Test", url, &page, false, &own).status,
            "clear"
        );

        let blocked = answer("HTTP/1.1 403 x\n\nSophos: this site is blocked: sophostest.com");
        let url = "http://sophostest.com/malware/index.html";
        let check = judge_answer("Test", url, &blocked, false, &["SophosTest"]);
        assert_eq!(
            (check.status, check.vendor.as_deref()),
            ("filtered", Some("Sophos"))
        );
        let portal = answer("HTTP/1.1 200 OK\n\nWelcome, please sign in");
        assert_eq!(
            judge_answer("Test", url, &portal, false, &["SophosTest"]).status,
            "filtered"
        );
    }

    #[test]
    fn no_answer_means_blocked_only_while_online() {
        let check = |url: &str, code| WebCheck {
            label: String::new(),
            url: url.into(),
            status: if code == 0 { "error" } else { "clear" },
            http_code: (code != 0).then_some(code),
            location: None,
            vendor: None,
            reason: String::new(),
        };
        let mut online = [check(BASELINE, 200), check("https://a.test", 0)];
        mark_blocked(&mut online);
        assert_eq!((online[0].status, online[1].status), ("clear", "blocked"));
        let mut offline = [check(BASELINE, 0), check("https://a.test", 0)];
        mark_blocked(&mut offline);
        assert_eq!((offline[0].status, offline[1].status), ("error", "error"));
    }

    #[test]
    fn ports_are_not_blamed_for_a_missing_connection() {
        let statuses = |statuses: [&'static str; 2], has_page| {
            let mut ports = statuses.map(|status| PortCheck {
                port: 1,
                protocol: "TCP",
                label: "",
                status,
                latency_ms: None,
            });
            excuse_ports(&mut ports, has_page);
            ports.map(|port| port.status)
        };
        assert_eq!(
            statuses(["blocked", "blocked"], false),
            ["unknown", "unknown"]
        );
        assert_eq!(
            statuses(["blocked", "blocked"], true),
            ["blocked", "blocked"]
        );
        assert_eq!(statuses(["blocked", "open"], false), ["blocked", "open"]);
    }

    fn dns(addresses: &[&str]) -> DnsAnswer {
        DnsAnswer {
            addresses: addresses.iter().map(|text| text.parse().unwrap()).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn compares_dns_answers() {
        let public = dns(&["172.66.147.243", "104.20.23.154"]);
        for (local, status, vendor) in [
            (dns(&["104.20.23.154"]), "clear", None),
            (dns(&["146.112.61.106"]), "filtered", Some("Cisco Umbrella")),
            (dns(&["208.91.112.55"]), "filtered", Some("Fortinet")),
            (dns(&["0.0.0.0"]), "filtered", None),
            (dns(&["127.0.0.1"]), "filtered", None),
            (dns(&["10.1.2.3"]), "filtered", None),
            (dns(&["192.168.1.1"]), "filtered", None),
            (dns(&["172.20.0.1"]), "filtered", None),
            (dns(&[]), "filtered", None),
            (dns(&["172.32.0.1"]), "differs", None),
        ] {
            let check = compare_answers("example.com", Some(&local), Some(&public));
            assert_eq!(
                (check.status, check.vendor.as_deref()),
                (status, vendor),
                "{local:?}"
            );
        }
        let nobody = dns(&[]);
        fn status(local: Option<&DnsAnswer>, doh: Option<&DnsAnswer>) -> &'static str {
            compare_answers("nas.test", local, doh).status
        }
        assert_eq!(status(Some(&nobody), Some(&nobody)), "clear");
        assert_eq!(status(Some(&dns(&["192.168.1.5"])), Some(&nobody)), "clear");
        assert_eq!(status(None, Some(&public)), "error");
        assert_eq!(status(Some(&public), None), "error");
        assert_eq!(status(Some(&dns(&["0.0.0.0"])), None), "filtered");
    }

    #[test]
    fn aliases_only_count_if_they_are_new() {
        let mut local = dns(&["5.5.5.5"]);
        local.aliases.push("blocked.securly.com.".into());
        let mut doh = dns(&["6.6.6.6"]);
        let check = compare_answers("a.test", Some(&local), Some(&doh));
        assert_eq!(check.vendor.as_deref(), Some("Securly"));
        doh.aliases = local.aliases.clone();
        assert_eq!(
            compare_answers("a.test", Some(&local), Some(&doh)).vendor,
            None
        );
    }

    #[test]
    fn reads_dns_tools() {
        let output = "; <<>> DiG 9.10.6 <<>> A www.a.test\n;; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1\n\
;www.a.test.\t\tIN\tA\nwww.a.test.\t60\tIN\tCNAME\tEdge.b.test.\nedge.b.test.\t60\tIN\tA\t1.2.3.4\n\
;; SERVER: 192.168.1.1#53(192.168.1.1)\n";
        let found = parse_dig(output).unwrap();
        assert_eq!(found.addresses, [Ipv4Addr::new(1, 2, 3, 4)]);
        assert_eq!(found.aliases, ["edge.b.test."]);
        assert_eq!(found.server.as_deref(), Some("192.168.1.1"));
        assert_eq!(
            parse_dig(";; connection timed out; no servers could be reached\n"),
            None
        );

        let json = r#"{"Status":0,"Answer":[{"type":5,"data":"Edge.b.test."},{"type":1,"data":"1.2.3.4"}]}"#;
        assert_eq!(parse_doh(json).unwrap().addresses, found.addresses);
        assert_eq!(parse_doh(r#"{"Status":3}"#), Some(DnsAnswer::default()));
        assert_eq!(parse_doh("<html>"), None);

        let servers =
            "resolver #1\n  nameserver[0] : 208.67.222.222\n  nameserver[1] : fe80::1%en0\n\
resolver #2\n  nameserver[0] : 208.67.222.222\n";
        assert_eq!(
            parse_dns_servers(servers),
            ["208.67.222.222", "fe80::1%en0"]
        );
        assert_eq!(dns_server_vendor("208.67.220.220"), Some("Cisco Umbrella"));
        assert_eq!(dns_server_vendor("1.1.1.1"), None);
    }

    #[test]
    fn reads_network_tools() {
        let output =
            "PING 1.1.1.1\n\n3 packets transmitted, 2 packets received, 33.3% packet loss\n\
round-trip min/avg/max/stddev = 4.738/5.431/6.345/0.674 ms\n";
        let expected = Ping {
            average_ms: Some(5.431),
            loss_percent: 33.3,
        };
        assert_eq!(parse_ping(output), Some(expected));
        let lost = "3 packets transmitted, 0 packets received, 100.0% packet loss\n";
        assert_eq!(parse_ping(lost).unwrap().average_ms, None);
        assert_eq!(parse_ping(""), None);

        let ports =
            "\nHardware Port: Thunderbolt\nDevice: en1\n\nHardware Port: Wi-Fi\nDevice: en0\n";
        assert_eq!(parse_port_name(ports, "en0").as_deref(), Some("Wi-Fi"));
        assert_eq!(parse_port_name(ports, "utun3"), None);

        assert!(has_outside_hop(
            " 1  192.168.1.1  3.2 ms\n 2  *\n 3  182.71.238.93  6.7 ms\n"
        ));
        assert!(!has_outside_hop(
            " 1  192.168.1.1  3.2 ms\n 2  10.0.0.1  4 ms\n 3  *\n"
        ));
    }

    #[test]
    fn reads_the_system_proxy() {
        let none = "<dictionary> {\n  ExceptionsList : <array> {\n    0 : *.local\n  }\n  FTPPassive : 1\n}\n";
        assert_eq!(parse_proxy(none), SystemProxy::default());
        let set =
            "<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 8080\n  HTTPProxy : proxy.a.test\n  \
HTTPSEnable : 0\n  HTTPSProxy : old.a.test\n  ProxyAutoConfigEnable : 1\n  \
ProxyAutoConfigURLString : http://pac.zscaler.net/a.pac\n}\n";
        let proxy = parse_proxy(set);
        assert!(proxy.enabled);
        assert_eq!(proxy.http_proxy.as_deref(), Some("proxy.a.test:8080"));
        assert_eq!(proxy.https_proxy, None);
        let pac = proxy.pac_url.unwrap();
        assert_eq!(pac, "http://pac.zscaler.net/a.pac");
        assert_eq!(page_vendor(&pac, ""), Some("Zscaler"));
    }

    #[test]
    fn reads_targets() {
        for (text, port, url, host, number) in [
            (
                "example.com",
                None,
                "https://example.com",
                "example.com",
                443,
            ),
            (
                " Example.com. ",
                None,
                "https://example.com",
                "example.com",
                443,
            ),
            (
                "https://a.web.app/x?y=1",
                None,
                "https://a.web.app/x?y=1",
                "a.web.app",
                443,
            ),
            ("http://a.test", None, "http://a.test", "a.test", 80),
            (
                "localhost:3000",
                None,
                "http://localhost:3000",
                "localhost",
                3000,
            ),
            (
                "a.test:9",
                Some(8443),
                "https://a.test:8443",
                "a.test",
                8443,
            ),
            ("a.test", Some(80), "http://a.test", "a.test", 80),
            (
                "192.168.1.1",
                None,
                "https://192.168.1.1",
                "192.168.1.1",
                443,
            ),
            ("[::1]:8080", None, "http://[::1]:8080", "::1", 8080),
        ] {
            let target = parse_target(text, port).expect(text);
            assert_eq!(
                (target.url.as_str(), target.host.as_str(), target.port),
                (url, host, number)
            );
        }
        for text in [
            "",
            "-oProxy",
            "a b.test",
            "a.test/x y",
            "ftp://a.test",
            "file:///etc/passwd",
            "a.test:99999",
            "a..test",
            "$(id).test",
            "a.test;ls",
            "user@a.test",
            "https://",
        ] {
            assert!(parse_target(text, None).is_err(), "{text}");
        }
        assert!(parse_target("a.test", Some(0)).is_err());
    }

    #[test]
    fn unnamed_guards_give_way_to_named_ones() {
        let signal = |guard: &str| DetectedGuard {
            guard: guard.into(),
            signal: "x".into(),
        };
        let mut signals = vec![signal(CUSTOM_GUARD), signal("Sophos"), signal("Sophos")];
        assert_eq!(list_guards(&mut signals), ["Sophos"]);
        assert_eq!(signals.len(), 2);
        let mut signals = vec![signal(UNKNOWN_FILTER), signal(CUSTOM_GUARD)];
        assert_eq!(list_guards(&mut signals), [CUSTOM_GUARD]);
        assert!(list_guards(&mut Vec::new()).is_empty());
    }

    #[test]
    fn slow_tools_are_stopped() {
        let start = Instant::now();
        let reply = run("/bin/sleep", &["20"], "", Duration::from_millis(100)).unwrap();
        assert_eq!(reply.code, None);
        let partly = run(
            "/bin/sh",
            &["-c", "echo hi; exec sleep 20"],
            "",
            Duration::from_millis(300),
        )
        .unwrap();
        assert_eq!((partly.code, partly.text.as_str()), (None, "hi\n"));
        let endless = run("/usr/bin/yes", &[], "", Duration::from_secs(5)).unwrap();
        assert_eq!(endless.text.len() as u64, READ_LIMIT);
        assert!(start.elapsed() < Duration::from_secs(4));
        assert_eq!(run("/bin/cat", &[], "hi", TOOL_LIMIT).unwrap().text, "hi");
    }

    #[test]
    fn finds_a_block_page_on_this_mac() {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = server.local_addr().unwrap().port();
        thread::spawn(move || {
            for stream in server.incoming().flatten() {
                let mut stream = stream;
                let _ = stream.read(&mut [0; 2048]);
                let _ = stream.write_all(
                    b"HTTP/1.1 403 Forbidden\r\nServer: xgfirewall\r\nConnection: close\r\n\r\nBlocked",
                );
            }
        });
        let result = probe_target(parse_target("127.0.0.1", Some(port)).unwrap());
        assert!(result.reachable && result.latency_ms.is_some());
        assert_eq!(
            (result.web.status, result.web.http_code),
            ("filtered", Some(403))
        );
        assert_eq!(result.detected_guards, ["Sophos"]);
        assert!(result.tls.is_none() && result.dns.is_none());
    }

    /// A firewall that signs example.com itself, and one nobody has heard of.
    #[test]
    fn notices_a_real_interception() {
        for (name, vendor) in [
            ("/C=GB/O=Sophos/CN=Sophos SSL CA_test", "Sophos"),
            ("/O=Springfield School/CN=Web Proxy", CUSTOM_CA),
        ] {
            let folder = std::env::temp_dir().join(format!(
                "histone-{}-{}",
                std::process::id(),
                vendor.len()
            ));
            std::fs::create_dir_all(&folder).unwrap();
            let port = TcpListener::bind("127.0.0.1:0")
                .unwrap()
                .local_addr()
                .unwrap()
                .port();
            let script = r#"
cd "$1" && {
  openssl=/usr/bin/openssl
  printf 'subjectAltName=DNS:example.com' > names
  $openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "$2" -keyout ca.key -out ca.pem
  $openssl req -newkey rsa:2048 -nodes -subj /CN=example.com -keyout site.key -out site.csr
  $openssl x509 -req -in site.csr -CA ca.pem -CAkey ca.key -set_serial 7 -days 2 -extfile names -out site.pem
} >/dev/null 2>&1
exec $openssl s_server -quiet -accept "$3" -cert site.pem -key site.key -CAfile ca.pem"#;
            let mut server = Command::new("/bin/sh")
                .args(["-c", script, "sh"])
                .arg(&folder)
                .args([name, &port.to_string()])
                // It spins if this has ended.
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let deadline = Instant::now() + Duration::from_secs(20);
            let mut certificate = None;
            while certificate.is_none() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(100));
                if connect("127.0.0.1", port).is_some() {
                    certificate = read_certificate("127.0.0.1", "example.com", port);
                }
            }
            let _ = server.kill();
            let _ = server.wait();
            let _ = std::fs::remove_dir_all(&folder);
            let check = judge_certificate("example.com", certificate.as_ref(), true);
            assert_eq!(
                (check.status, check.vendor.as_deref()),
                ("inspected", Some(vendor))
            );
            assert_eq!(certificate.unwrap().names, ["example.com"]);
        }
    }

    #[test]
    fn closed_ports_are_unreachable() {
        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let result = probe_target(parse_target("127.0.0.1", Some(port)).unwrap());
        assert!(!result.reachable);
        assert_eq!(result.web.status, "error");
        assert_eq!(result.web.reason, "Connection refused");
    }

    /// `cargo test real_network -- --ignored --nocapture`
    #[test]
    #[ignore = "asks the real network"]
    fn real_network() {
        let start = Instant::now();
        println!(
            "{}",
            serde_json::to_string_pretty(&run_full_probe()).unwrap()
        );
        println!("took {:?}", start.elapsed());
        for target in [
            "github.com",
            "http://neverssl.com",
            "https://self-signed.badssl.com",
        ] {
            let result = network_probe_custom(target.into(), None).unwrap();
            println!("{}", serde_json::to_string(&result).unwrap());
        }
    }
}
