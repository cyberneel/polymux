// Polymux as a Windows app. It starts the server it ships with, either right here (on psmux, a tmux
// for Windows) or inside a WSL distribution (on real tmux), and shows the dashboard in a window.
// Closing the window leaves it in the tray. Sessions belong to tmux, so they outlast the app.
// It also runs on Linux, with the system's tmux, which is how it gets tried out there.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::thread::sleep;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::menu::{CheckMenuItem, Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, RunEvent, State, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt;

/// The browser side keeps its settings per address, so the port stays the same between runs when it can.
const PORT: u16 = 18787;
/// What wsl.sh exits with when the distribution has no tmux.
const NO_TMUX: i32 = 42;

struct Polymux {
    port: u16,
    /// Made up on every start: this app is the only one that logs in here.
    password: String,
    /// The app's own page, where you choose where sessions run.
    page: Url,
    server: Mutex<Option<Child>>,
}

#[derive(Serialize)]
struct Places {
    /// "windows", or the name of a WSL distribution. Empty until one is chosen.
    chosen: String,
    distros: Vec<String>,
}

#[derive(Serialize)]
struct Failure {
    no_tmux: bool,
    log: String,
}

impl<E: std::error::Error> From<E> for Failure {
    fn from(e: E) -> Self {
        Failure { no_tmux: false, log: e.to_string() }
    }
}

fn free_port() -> u16 {
    // A server from a moment ago may still be saving its sessions, so wait a little for it.
    for _ in 0..30 {
        if TcpListener::bind(("127.0.0.1", PORT)).is_ok() {
            return PORT;
        }
        sleep(Duration::from_millis(100));
    }
    TcpListener::bind(("127.0.0.1", 0)).and_then(|l| l.local_addr()).map_or(PORT, |a| a.port())
}

fn random_password() -> String {
    let mut b = [0u8; 24];
    getrandom::fill(&mut b).expect("the system's random numbers");
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn healthy(port: u16) -> bool {
    let ask = || -> std::io::Result<String> {
        let mut s = TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_secs(1))?;
        s.set_read_timeout(Some(Duration::from_secs(2)))?;
        write!(s, "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n")?;
        let mut head = [0; 12];
        s.read_exact(&mut head)?;
        Ok(String::from_utf8_lossy(&head).into_owned())
    };
    ask().is_ok_and(|head| head == "HTTP/1.1 200")
}

/// A program that runs without a console window of its own.
fn program(path: impl AsRef<std::ffi::OsStr>) -> Command {
    #[allow(unused_mut)]
    let mut c = Command::new(path);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut c, 0x0800_0000); // CREATE_NO_WINDOW
    c
}

/// The last lines of a log, enough to show what went wrong.
fn tail(log: &Path) -> String {
    let text = fs::read(log).unwrap_or_default();
    let text = String::from_utf8_lossy(&text);
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    lines[lines.len().saturating_sub(12)..].join("\n")
}

fn payload(app: &AppHandle) -> tauri::Result<PathBuf> {
    // Windows hands out \\?\ paths here, which neither Node nor bash can use.
    let dir = app.path().resource_dir()?.join("payload");
    Ok(PathBuf::from(dir.to_string_lossy().trim_start_matches(r"\\?\")))
}

fn data(app: &AppHandle) -> tauri::Result<PathBuf> {
    let dir = app.path().app_local_data_dir()?;
    fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn on_windows(app: &AppHandle) -> Result<Command, Failure> {
    let ship = payload(app)?.join("polymux");
    let dir = data(app)?;
    let mut c = program(ship.join(if cfg!(windows) { "node.exe" } else { "node" }));
    // psmux keeps running with the sessions. From a copy, it doesn't hold the installed files when
    // Polymux updates. The folder is named after the build, so a new psmux never overwrites a running one.
    if let Ok(tmux) = fs::metadata(ship.join("mux").join("tmux.exe")) {
        let mux = dir.join(format!("mux-{:x}", tmux.len()));
        if !mux.join("tmux.exe").exists() {
            fs::create_dir_all(&mux)?;
            for f in ["psmux.exe", "tmux.exe"] {
                fs::copy(ship.join("mux").join(f), mux.join(f))?;
            }
        }
        let path = std::env::var_os("PATH").unwrap_or_default();
        c.env("PATH", std::env::join_paths(std::iter::once(mux).chain(std::env::split_paths(&path)))?);
    }
    // Run from the data folder: psmux keeps its starting folder open too.
    c.arg(ship.join("server").join("src").join("server.js")).current_dir(dir);
    Ok(c)
}

fn in_wsl(app: &AppHandle, distro: &str) -> Result<Command, Failure> {
    let mut c = program("wsl.exe");
    c.args(["-d", distro, "--cd"]).arg(payload(app)?);
    Ok(c)
}

/// WSL's own list is in the registry. Asking wsl.exe instead can stop at "press any key to install".
fn distros() -> Vec<String> {
    let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss";
    let out = program("reg.exe").args(["query", key, "/s", "/v", "DistributionName"]).stdin(Stdio::null()).output();
    out.map(|o| distro_names(&String::from_utf8_lossy(&o.stdout))).unwrap_or_default()
}

fn distro_names(reg: &str) -> Vec<String> {
    reg.lines()
        .filter_map(|l| l.trim().strip_prefix("DistributionName")?.split_once("REG_SZ"))
        .map(|(_, name)| name.trim().to_string())
        .filter(|name| !name.starts_with("docker-desktop")) // Docker's own, nothing to work in
        .collect()
}

#[tauri::command(async)]
fn places(app: AppHandle) -> Places {
    let chosen = data(&app).ok().and_then(|d| fs::read_to_string(d.join("place")).ok()).unwrap_or_default();
    Places { chosen: chosen.trim().into(), distros: distros() }
}

#[tauri::command(async)]
fn start(app: AppHandle, polymux: State<Polymux>, place: String) -> Result<(), Failure> {
    stop(&polymux);
    let port = polymux.port;
    let log = data(&app)?.join("server.log");
    let out = File::create(&log)?;
    let mut c = if place == "windows" {
        on_windows(&app)?
    } else {
        let mut c = in_wsl(&app, &place)?;
        c.args(["-e", "bash", "./wsl.sh"]);
        // Which of the variables below WSL passes on to Linux.
        let passed = "PORT/u:POLYMUX_BIND/u:POLYMUX_PASSWORD/u:POLYMUX_UPDATE_CHECK/u:POLYMUX_STOP_WITH_STDIN/u";
        let theirs = std::env::var("WSLENV").unwrap_or_default();
        c.env("WSLENV", if theirs.is_empty() { passed.into() } else { format!("{theirs}:{passed}") });
        c
    };
    c.env("PORT", port.to_string())
        .env("POLYMUX_BIND", "127.0.0.1")
        .env("POLYMUX_PASSWORD", &polymux.password)
        .env("POLYMUX_UPDATE_CHECK", "off") // it updates a git checkout, which this isn't
        .env("POLYMUX_STOP_WITH_STDIN", "1")
        .stdin(Stdio::piped())
        .stdout(out.try_clone()?)
        .stderr(out);
    let mut child = c.spawn()?;
    let id = child.id();
    let began = Instant::now();
    while !healthy(port) {
        if let Some(status) = child.try_wait()? {
            return Err(Failure { no_tmux: status.code() == Some(NO_TMUX), log: tail(&log) });
        }
        if began.elapsed() > Duration::from_secs(120) {
            let _ = child.kill();
            return Err(Failure { no_tmux: false, log: format!("The server didn't answer.\n{}", tail(&log)) });
        }
        sleep(Duration::from_millis(200));
    }
    *polymux.server.lock().unwrap() = Some(child);
    fs::write(data(&app)?.join("place"), &place)?;
    go(&app, format!("http://127.0.0.1:{port}/").parse()?);

    // If it ever dies by itself, say so instead of leaving a dead page.
    std::thread::spawn(move || loop {
        sleep(Duration::from_secs(1));
        let polymux = app.state::<Polymux>();
        let mut server = polymux.server.lock().unwrap();
        match server.as_mut() {
            Some(c) if c.id() == id => {
                if matches!(c.try_wait(), Ok(None)) {
                    continue;
                }
                *server = None;
                drop(server);
                show_page(&app, "stopped");
            }
            _ => {}
        }
        return;
    });
    Ok(())
}

#[tauri::command(async)]
fn install_tmux(app: AppHandle, distro: String) -> Result<(), Failure> {
    let out = in_wsl(&app, &distro)?.args(["-u", "root", "-e", "bash", "./wsl.sh", "tmux"]).stdin(Stdio::null()).output()?;
    if out.status.success() {
        return Ok(());
    }
    Err(Failure { no_tmux: true, log: String::from_utf8_lossy(&[out.stdout, out.stderr].concat()).into_owned() })
}

/// Ask the server to save its sessions and stop, by closing its input.
fn stop(polymux: &Polymux) {
    let Some(mut child) = polymux.server.lock().unwrap().take() else { return };
    drop(child.stdin.take());
    for _ in 0..70 {
        if !matches!(child.try_wait(), Ok(None)) {
            return;
        }
        sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
}

fn go(app: &AppHandle, url: Url) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.navigate(url);
    }
}

fn show_page(app: &AppHandle, why: &str) {
    let mut page = app.state::<Polymux>().page.clone();
    page.set_query(Some(why));
    go(app, page);
}

fn show(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Links leave for the real browser. Only web and mail ones: a terminal can print any link it likes.
fn open_outside(url: &Url) {
    if matches!(url.scheme(), "http" | "https" | "mailto") {
        let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
    }
}

fn main() {
    let port = free_port();
    let hidden = std::env::args().any(|a| a == "--hidden");
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app))) // has to be the first plugin
        .plugin(tauri_plugin_autostart::Builder::new().arg("--hidden").build())
        .invoke_handler(tauri::generate_handler![places, start, install_tmux])
        .setup(move |app| {
            let password = random_password();
            let origin = format!("http://127.0.0.1:{port}");
            // The dashboard's login page, filled in. It shows up on the first start, and again if the login expires.
            let log_in = format!(
                "if (location.origin === '{origin}' && location.pathname === '/login.html') fetch('/api/login', \
                 {{ method: 'POST', headers: {{ 'content-type': 'application/json' }}, body: '{{\"password\":\"{password}\"}}' }})\
                 .then((r) => {{ if (r.ok) location.replace('/'); }});"
            );
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Polymux")
                .inner_size(1400.0, 900.0)
                .min_inner_size(420.0, 480.0)
                .visible(!hidden)
                .disable_drag_drop_handler() // or the page never sees files dropped on it
                .initialization_script(log_in)
                .on_navigation(move |url| {
                    let ours = url.origin().ascii_serialization() == origin
                        || url.host_str() == Some("tauri.localhost")
                        || !matches!(url.scheme(), "http" | "https" | "mailto");
                    if !ours {
                        open_outside(url);
                    }
                    ours
                })
                .on_new_window(|url, _| {
                    open_outside(&url);
                    NewWindowResponse::Deny
                })
                .build()?;
            app.manage(Polymux { port, password, page: window.url()?, server: Mutex::new(None) });

            let open = MenuItem::with_id(app, "open", "Open Polymux", true, None::<&str>)?;
            let place = MenuItem::with_id(app, "place", "Choose where sessions run…", true, None::<&str>)?;
            let login = CheckMenuItem::with_id(app, "login", "Start when I sign in", true, app.autolaunch().is_enabled().unwrap_or(false), None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit (sessions keep running)", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &place, &login, &quit])?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().cloned().expect("the app's icon"))
                .tooltip("Polymux")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, e| match e.id.as_ref() {
                    "open" => show(app),
                    "place" => {
                        show_page(app, "choose");
                        show(app);
                    }
                    "login" => {
                        let auto = app.autolaunch();
                        let _ = if auto.is_enabled().unwrap_or(false) { auto.disable() } else { auto.enable() };
                        let _ = login.set_checked(auto.is_enabled().unwrap_or(false));
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, e| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                        show(tray.app_handle());
                    }
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, e| {
            if let WindowEvent::CloseRequested { api, .. } = e {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("Polymux couldn't start")
        .run(|app, e| {
            if let RunEvent::Exit = e {
                stop(&app.state::<Polymux>());
            }
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn distros_come_from_the_registry_listing() {
        let reg = "\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss\\{0c3e}\r\n    \
                   DistributionName    REG_SZ    Ubuntu-24.04\r\n\r\nHKEY_CURRENT_USER\\…\\{9f1a}\r\n    \
                   DistributionName    REG_SZ    docker-desktop\r\n\r\nHKEY_CURRENT_USER\\…\\{77aa}\r\n    \
                   DistributionName    REG_SZ    My Arch\r\n\r\nEnd of search: 3 match(es) found.\r\n";
        assert_eq!(super::distro_names(reg), ["Ubuntu-24.04", "My Arch"]);
        assert!(super::distro_names("ERROR: The system was unable to find the specified registry key or value.").is_empty());
    }
}
