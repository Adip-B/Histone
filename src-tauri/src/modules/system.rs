//! Live hardware numbers and the busiest processes.
//!
//! `sysinfo` reads most of it. macOS doesn't let it see what processes of other
//! users take up, and those include WindowServer and most of the system, so
//! `ps`, which may look, fills these in.
//!
//! Nothing is read, or even set up, until the page asks.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use sysinfo::{Disks, Networks, Pid, ProcessRefreshKind, ProcessesToUpdate, System};
use tauri::State;

use super::gpu::{Gpu, Gpus};
use super::ports::{describe_uptime, end_process, output_of};

/// Unless the page has room for more.
const TOP_PROCESSES: usize = 8;
const MOST_PROCESSES: usize = 40;

/// Processor use is what was used up since the last reading. Two readings this
/// close say little, so the last one is used again, such as for another order.
const FRESH: Duration = Duration::from_millis(300);
/// After a longer break, that would be the average over the break and not what
/// happens now, so the counting starts over.
const STALE: Duration = Duration::from_secs(5);
const BETWEEN_READINGS: Duration = Duration::from_millis(250);
/// The disk and the battery change slowly.
const SLOW: Duration = Duration::from_secs(10);

// ---------------------------------------------------------------------------
// What the frontend sees
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemSnapshot {
    pub host: Host,
    pub cpu: Cpu,
    pub memory: Memory,
    /// The startup disk.
    pub disk: Option<Disk>,
    /// `None` on Macs without one.
    pub battery: Option<Battery>,
    /// These two only if the page asked for them, as only large windows show them.
    pub gpu: Option<Gpu>,
    pub network: Option<Network>,
    pub top_processes: Vec<ProcessUsage>,
    /// Those the page asked about that still run, wherever they rank.
    pub watched_processes: Vec<ProcessUsage>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Host {
    pub hostname: String,
    pub os_version: String,
    pub cpu_brand: String,
    pub core_count: usize,
    pub uptime_seconds: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cpu {
    /// Of all cores together, so never above 100.
    pub usage_percent: f32,
    pub load_one: f64,
    pub load_five: f64,
    pub load_fifteen: f64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Memory {
    pub used_bytes: u64,
    pub total_bytes: u64,
    pub available_bytes: u64,
    pub swap_used_bytes: u64,
    pub swap_total_bytes: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Disk {
    pub name: String,
    pub mount_point: String,
    pub used_bytes: u64,
    pub total_bytes: u64,
    pub available_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Battery {
    pub percent: u8,
    /// "Charging", "On Battery", "Charged" or "Not Charging".
    pub state: String,
    /// Until it is empty or full, such as "5h 23m".
    pub time_remaining: Option<String>,
}

/// What goes through Wi-Fi and cables. A VPN's data is in there too, as it takes the
/// same way in the end.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Network {
    /// In bytes a second.
    pub received_rate: f64,
    pub sent_rate: f64,
    /// Since the Mac was started.
    pub received_bytes: u64,
    pub sent_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessUsage {
    pub pid: u32,
    pub name: String,
    /// Of one core, as in Activity Monitor, so it can be above 100.
    pub cpu_percent: f32,
    pub memory_bytes: u64,
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/// Kept between readings, so that each only updates what changed.
#[derive(Default)]
pub struct Monitor(Mutex<Option<Machine>>);

struct Machine {
    system: System,
    disks: Disks,
    battery: Option<Battery>,
    gpus: Gpus,
    gpu: Option<Gpu>,
    networks: Networks,
    network: Option<Network>,
    network_read_at: Option<Instant>,
    /// What `ps` says about processes that `sysinfo` can't look into.
    hidden: HashMap<u32, Usage>,
    hidden_read_at: Option<Instant>,
    read_at: Option<Instant>,
    slow_read_at: Option<Instant>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Usage {
    cpu_percent: f32,
    memory_bytes: u64,
}

#[derive(Clone, Copy)]
enum Order {
    Cpu,
    Memory,
}

impl Order {
    fn compare(self, a: Usage, b: Usage) -> Ordering {
        let by_cpu = b.cpu_percent.total_cmp(&a.cpu_percent);
        let by_memory = b.memory_bytes.cmp(&a.memory_bytes);
        match self {
            Order::Cpu => by_cpu.then(by_memory),
            Order::Memory => by_memory.then(by_cpu),
        }
    }
}

impl Machine {
    fn new() -> Self {
        Self {
            system: System::new(),
            disks: Disks::new_with_refreshed_list(),
            battery: None,
            gpus: Gpus::default(),
            gpu: None,
            networks: Networks::new(),
            network: None,
            network_read_at: None,
            hidden: HashMap::new(),
            hidden_read_at: None,
            read_at: None,
            slow_read_at: None,
        }
    }

    /// `ps` takes longer than the rest together, so it only runs for a list of all
    /// processes.
    fn refresh_hidden(&mut self) {
        if self.hidden_read_at.is_some_and(|at| at.elapsed() < FRESH) {
            return;
        }
        self.hidden = output_of("/bin/ps", &["-axo", "pid=,%cpu=,rss="])
            .map(|output| parse_usage(&output))
            .unwrap_or_default();
        self.hidden_read_at = Some(Instant::now());
    }

    fn refresh(&mut self) {
        let age = self.read_at.map(|at| at.elapsed());
        if age.is_some_and(|age| age < FRESH) {
            return;
        }
        if age.is_none_or(|age| age > STALE) {
            // `sysinfo` lists a new process the first time it sees it, and only
            // starts counting the second time.
            self.read_usage();
            self.read_usage();
            thread::sleep(BETWEEN_READINGS);
        }
        self.read_usage();
        self.system.refresh_memory();
        self.read_at = Some(Instant::now());

        if self.slow_read_at.is_none_or(|at| at.elapsed() >= SLOW) {
            if let Some(disk) = self.disks.iter_mut().find(|disk| is_startup(disk)) {
                disk.refresh();
            }
            self.battery = output_of("/usr/bin/pmset", &["-g", "batt"])
                .ok()
                .and_then(|output| parse_battery(&output));
            self.slow_read_at = Some(Instant::now());
        }
    }

    /// Reads what only large windows show. Without `is_wanted`, forgets it.
    fn refresh_extras(&mut self, is_wanted: bool) {
        if !is_wanted {
            self.gpu = None;
            self.network = None;
            self.network_read_at = None;
            return;
        }
        let age = self.network_read_at.map(|at| at.elapsed());
        if age.is_some_and(|age| age < FRESH) {
            return;
        }
        if age.is_none_or(|age| age > STALE) {
            self.networks.refresh(true);
            self.network_read_at = Some(Instant::now());
            thread::sleep(BETWEEN_READINGS);
        }
        let seconds = self
            .network_read_at
            .map_or(1.0, |at| at.elapsed().as_secs_f64());
        self.networks.refresh(true);
        self.network_read_at = Some(Instant::now());
        self.network = Some(add_up(&self.networks, seconds));
        self.gpu = self.gpus.read();
    }

    fn read_usage(&mut self) {
        self.system.refresh_cpu_usage();
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_cpu().with_memory(),
        );
    }

    fn snapshot(&self, order: Order, count: usize, watched: &[u32]) -> SystemSnapshot {
        let load = System::load_average();
        SystemSnapshot {
            host: self.host(),
            cpu: Cpu {
                usage_percent: self.system.global_cpu_usage(),
                load_one: load.one,
                load_five: load.five,
                load_fifteen: load.fifteen,
            },
            memory: Memory {
                used_bytes: self.system.used_memory(),
                total_bytes: self.system.total_memory(),
                available_bytes: self.system.available_memory(),
                swap_used_bytes: self.system.used_swap(),
                swap_total_bytes: self.system.total_swap(),
            },
            disk: self.disk(),
            battery: self.battery.clone(),
            gpu: self.gpu.clone(),
            network: self.network.clone(),
            top_processes: self.top_processes(order, count),
            watched_processes: watched
                .iter()
                .filter_map(|pid| Some(self.describe(*pid, self.usage_of(*pid)?)))
                .collect(),
        }
    }

    fn host(&self) -> Host {
        let cores = self.system.cpus();
        Host {
            hostname: System::host_name().unwrap_or_default(),
            os_version: System::long_os_version().unwrap_or_else(|| "macOS".into()),
            cpu_brand: cores
                .first()
                .map(|core| core.brand().trim().into())
                .unwrap_or_default(),
            core_count: cores.len(),
            uptime_seconds: System::uptime(),
        }
    }

    fn disk(&self) -> Option<Disk> {
        let disk = self.disks.iter().find(|disk| is_startup(disk))?;
        let (total, available) = (disk.total_space(), disk.available_space());
        Some(Disk {
            name: disk.name().to_string_lossy().into(),
            mount_point: disk.mount_point().to_string_lossy().into(),
            used_bytes: total.saturating_sub(available),
            total_bytes: total,
            available_bytes: available,
        })
    }

    fn top_processes(&self, order: Order, count: usize) -> Vec<ProcessUsage> {
        let mut usages: Vec<_> = self
            .system
            .processes()
            .keys()
            .filter_map(|pid| Some((pid.as_u32(), self.usage_of(pid.as_u32())?)))
            .collect();
        usages.sort_unstable_by(|(a_pid, a), (b_pid, b)| {
            order.compare(*a, *b).then_with(|| a_pid.cmp(b_pid))
        });
        usages.truncate(count);
        usages
            .into_iter()
            .map(|(pid, usage)| self.describe(pid, usage))
            .collect()
    }

    /// `None` once it has ended.
    fn usage_of(&self, pid: u32) -> Option<Usage> {
        let process = self.system.process(Pid::from_u32(pid))?;
        let own = Usage {
            cpu_percent: process.cpu_usage(),
            memory_bytes: process.memory(),
        };
        // Every process that `sysinfo` can look into has some memory.
        let is_hidden = own.memory_bytes == 0;
        Some(match self.hidden.get(&pid) {
            Some(usage) if is_hidden => *usage,
            _ => own,
        })
    }

    fn describe(&self, pid: u32, usage: Usage) -> ProcessUsage {
        let process = self.system.process(Pid::from_u32(pid));
        ProcessUsage {
            pid,
            name: process
                .map(|process| process.name().to_string_lossy().into())
                .unwrap_or_default(),
            cpu_percent: usage.cpu_percent,
            memory_bytes: usage.memory_bytes,
        }
    }
}

fn is_startup(disk: &sysinfo::Disk) -> bool {
    disk.mount_point() == Path::new("/")
}

/// Real connections are called `en` and a number. The rest, such as tunnels and what this
/// Mac says to itself, would count the same data twice.
fn is_connection(name: &str) -> bool {
    name.strip_prefix("en")
        .is_some_and(|number| number.parse::<u32>().is_ok())
}

fn add_up(networks: &Networks, seconds: f64) -> Network {
    let mut sum = Network {
        received_rate: 0.0,
        sent_rate: 0.0,
        received_bytes: 0,
        sent_bytes: 0,
    };
    for (_, data) in networks.iter().filter(|(name, _)| is_connection(name)) {
        sum.received_rate += data.received() as f64 / seconds;
        sum.sent_rate += data.transmitted() as f64 / seconds;
        sum.received_bytes += data.total_received();
        sum.sent_bytes += data.total_transmitted();
    }
    sum
}

/// Reads `ps -o pid=,%cpu=,rss=`, whose last column is in KB.
fn parse_usage(output: &str) -> HashMap<u32, Usage> {
    output
        .lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            let pid = words.next()?.parse().ok()?;
            let cpu_percent = words.next()?.parse().ok()?;
            let kilobytes: u64 = words.next()?.parse().ok()?;
            let usage = Usage {
                cpu_percent,
                memory_bytes: kilobytes * 1024,
            };
            Some((pid, usage))
        })
        .collect()
}

/// Reads `pmset -g batt`, such as
/// ` -InternalBattery-0 (id=1)\t85%; discharging; 5:23 remaining present: true`.
/// Desktop Macs can list a UPS instead, which isn't the Mac's own battery.
fn parse_battery(output: &str) -> Option<Battery> {
    let line = output
        .lines()
        .find(|line| line.contains("InternalBattery"))?;
    let mut parts = line.split_once('\t')?.1.split(';').map(str::trim);
    let percent: u8 = parts.next()?.strip_suffix('%')?.parse().ok()?;
    let state = match parts.next()? {
        "charging" | "finishing charge" => "Charging",
        "discharging" => "On Battery",
        "charged" => "Charged",
        // Plugged in, but holding its level: "AC attached".
        _ => "Not Charging",
    };
    Some(Battery {
        percent: percent.min(100),
        state: state.into(),
        time_remaining: parts.next().and_then(parse_remaining),
    })
}

/// Reads `5:23 remaining present: true`. macOS says `(no estimate)` until it has
/// one, and `0:00` when there is nothing to wait for.
fn parse_remaining(text: &str) -> Option<String> {
    let (time, _) = text.split_once(" remaining")?;
    let (hours, minutes) = time.split_once(':')?;
    let minutes = hours.parse::<u64>().ok()? * 60 + minutes.parse::<u64>().ok()?;
    (minutes > 0).then(|| describe_uptime(minutes * 60))
}

// ---------------------------------------------------------------------------
// Commands. Both wait for other processes, so they stay off the main thread.
// ---------------------------------------------------------------------------

/// `sort_by` is "memory", the default, or "cpu". With `brief`, only the numbers for
/// the whole Mac are up to date. `extras` adds the GPU and the network, and `count` is how
/// many processes there is room for.
#[tauri::command(async)]
pub fn system_get_snapshot(
    monitor: State<'_, Monitor>,
    sort_by: Option<String>,
    watch: Option<Vec<u32>>,
    brief: Option<bool>,
    extras: Option<bool>,
    count: Option<usize>,
) -> Result<SystemSnapshot, String> {
    let order = match sort_by.as_deref() {
        None | Some("memory") => Order::Memory,
        Some("cpu") => Order::Cpu,
        Some(other) => return Err(format!("Processes can't be sorted by {other}")),
    };
    let mut machine = monitor.0.lock().unwrap_or_else(PoisonError::into_inner);
    let machine = machine.get_or_insert_with(Machine::new);
    machine.refresh();
    machine.refresh_extras(extras.unwrap_or(false));
    if !brief.unwrap_or(false) || machine.hidden_read_at.is_none() {
        machine.refresh_hidden();
    }
    let count = count.unwrap_or(TOP_PROCESSES).min(MOST_PROCESSES);
    Ok(machine.snapshot(order, count, &watch.unwrap_or_default()))
}

#[tauri::command(async)]
pub fn system_kill_process(pid: u32, force: bool) -> Result<(), String> {
    end_process(pid, force)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn battery(status: &str) -> Option<Battery> {
        parse_battery(&format!(
            "Now drawing from 'AC Power'\n -InternalBattery-0 (id=24248419)\t{status} present: true\n"
        ))
    }

    #[test]
    fn reads_the_battery() {
        for (status, percent, state, time) in [
            (
                "85%; discharging; 5:23 remaining",
                85,
                "On Battery",
                Some("5h 23m"),
            ),
            ("9%; discharging; (no estimate)", 9, "On Battery", None),
            ("60%; charging; 0:45 remaining", 60, "Charging", Some("45m")),
            (
                "97%; finishing charge; 0:10 remaining",
                97,
                "Charging",
                Some("10m"),
            ),
            ("100%; charged; 0:00 remaining", 100, "Charged", None),
            ("77%; AC attached; not charging", 77, "Not Charging", None),
        ] {
            let expected = Battery {
                percent,
                state: state.into(),
                time_remaining: time.map(Into::into),
            };
            assert_eq!(battery(status), Some(expected), "{status}");
        }
    }

    #[test]
    fn desktop_macs_have_no_battery() {
        assert_eq!(parse_battery("Now drawing from 'AC Power'\n"), None);
        let ups = "Now drawing from 'AC Power'\n -Back-UPS (id=1)\t100%; charging present: true\n";
        assert_eq!(parse_battery(ups), None);
        assert_eq!(parse_battery(""), None);
    }

    #[test]
    fn reads_what_ps_lists() {
        let usage = parse_usage("  429  33.8 135504\n    1   0.0  26960\nnonsense\n");
        assert_eq!(usage.len(), 2);
        assert_eq!(
            usage[&429],
            Usage {
                cpu_percent: 33.8,
                memory_bytes: 135504 * 1024
            }
        );
    }

    #[test]
    fn sorts_by_either_column() {
        let busy = Usage {
            cpu_percent: 90.0,
            memory_bytes: 1,
        };
        let big = Usage {
            cpu_percent: 0.0,
            memory_bytes: 9,
        };
        assert_eq!(Order::Cpu.compare(busy, big), Ordering::Less);
        assert_eq!(Order::Memory.compare(busy, big), Ordering::Greater);
    }

    #[test]
    fn describes_this_mac() {
        let mut busy = Command::new("/usr/bin/yes")
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut machine = Machine::new();
        machine.refresh();
        machine.refresh_hidden();
        let snapshot = machine.snapshot(Order::Cpu, 12, &[busy.id(), 1, u32::MAX]);
        let _ = busy.kill();
        let _ = busy.wait();

        assert!(snapshot.host.core_count > 0);
        assert!(!snapshot.host.cpu_brand.is_empty());
        assert!(snapshot.host.os_version.starts_with("macOS"));
        assert!((0.0..=100.0).contains(&snapshot.cpu.usage_percent));
        let memory = &snapshot.memory;
        assert!(memory.used_bytes > 0 && memory.used_bytes <= memory.total_bytes);
        let disk = snapshot.disk.expect("every Mac has a startup disk");
        assert_eq!(disk.mount_point, "/");
        assert_eq!(disk.used_bytes + disk.available_bytes, disk.total_bytes);

        assert_eq!(snapshot.top_processes.len(), 12);
        assert!(snapshot.gpu.is_none() && snapshot.network.is_none());
        assert!(snapshot
            .top_processes
            .windows(2)
            .all(|pair| pair[0].cpu_percent >= pair[1].cpu_percent));

        // The one that doesn't exist is left out.
        let [yes, launchd] = &snapshot.watched_processes[..] else {
            panic!("{:?}", snapshot.watched_processes);
        };
        assert_eq!(yes.name, "yes");
        assert!(yes.cpu_percent > 20.0, "{yes:?}");
        // Runs as another user, so only `ps` knows.
        assert_eq!(launchd.name, "launchd");
        assert!(launchd.memory_bytes > 0);
    }

    #[test]
    fn forgets_a_process_that_ended() {
        let mut child = Command::new("/bin/sleep").arg("1000").spawn().unwrap();
        let mut machine = Machine::new();
        machine.refresh();
        assert!(machine.usage_of(child.id()).is_some());
        end_process(child.id(), false).unwrap();
        child.wait().unwrap();
        machine.read_usage();
        assert!(machine.usage_of(child.id()).is_none());
    }

    #[test]
    fn another_order_needs_no_new_reading() {
        let mut machine = Machine::new();
        machine.refresh();
        let first = machine.read_at;
        machine.refresh();
        assert_eq!(machine.read_at, first);
    }

    #[test]
    fn counts_every_byte_once() {
        for name in ["en0", "en12"] {
            assert!(is_connection(name), "{name}");
        }
        for name in ["lo0", "utun3", "bridge0", "awdl0", "anpi0", "en", "english"] {
            assert!(!is_connection(name), "{name}");
        }
    }

    #[test]
    fn reads_the_network_only_when_asked() {
        let mut machine = Machine::new();
        machine.refresh_extras(true);
        let network = machine.network.clone().expect("it was asked for");
        assert!(network.received_rate >= 0.0 && network.sent_rate >= 0.0);
        let first = machine.network_read_at;
        machine.refresh_extras(true);
        assert_eq!(machine.network_read_at, first, "still fresh");
        machine.refresh_extras(false);
        assert!(machine.network.is_none() && machine.gpu.is_none());
    }

    #[test]
    fn sends_camel_case_to_the_frontend() {
        let mut machine = Machine::new();
        machine.refresh();
        machine.refresh_extras(true);
        let json = serde_json::to_value(machine.snapshot(Order::Memory, 8, &[])).unwrap();
        for path in [
            "/host/uptimeSeconds",
            "/cpu/usagePercent",
            "/cpu/loadFifteen",
            "/memory/swapUsedBytes",
            "/disk/availableBytes",
            "/topProcesses/0/memoryBytes",
            "/network/receivedRate",
            "/network/sentBytes",
        ] {
            assert!(
                json.pointer(path).is_some_and(|value| value.is_number()),
                "{path}"
            );
        }
    }
}
