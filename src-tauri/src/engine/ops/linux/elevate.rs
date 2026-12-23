//! Права администратора в Linux. Обычный путь — окно polkit (`pkexec`). Нет
//! polkit или некому показать окно (sway, i3, свой набор программ) — открываем
//! терминал: пароль спросит `sudo`, `doas` или `su`. Скрипт в обоих случаях
//! один и тот же, итог — последняя строка его вывода.

use std::fs;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub enum Outcome {
    /// Скрипт отработал — его вывод.
    Done(String),
    /// Пароль не ввели или окно закрыли.
    Cancelled,
    /// Спросить пароль нечем.
    NoWay,
}

/// Программа из `PATH` или обычных папок (у окна из меню `PATH` бывает короче).
fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .chain(["/usr/bin", "/bin", "/usr/local/bin", "/usr/sbin", "/sbin", "/run/wrappers/bin", "/run/current-system/sw/bin"].map(PathBuf::from))
        .map(|d| d.join(name))
        .find(|p| p.is_file())
}

/// Чей это wpx: конфиг движка должен остаться читаемым для него.
pub fn uid() -> u32 {
    fs::metadata("/proc/self").map(|m| m.uid()).unwrap_or(0)
}

/// Помощник из пакета (deb, rpm): с ним окно пароля пишет, что делает wpx, а не
/// показывает команду. В AppImage его нет — там просто bash.
const HELPER: &str = "/usr/lib/wpx/wpx-admin";

/// Файл, который можно запускать от root: хозяин — root, больше никто его не
/// изменит.
fn trusted(p: &Path) -> bool {
    fs::symlink_metadata(p).is_ok_and(|m| m.is_file() && m.uid() == 0 && m.mode() & 0o022 == 0)
}

pub fn run(script: &str) -> Outcome {
    let bash = which("bash").unwrap_or_else(|| "/bin/bash".into());
    if let Some(pkexec) = which("pkexec") {
        let mut cmd = Command::new(pkexec);
        if trusted(Path::new(HELPER)) { cmd.arg(HELPER) } else { cmd.arg(&bash).arg("-c") };
        if let Ok(o) = cmd.arg(script).stdin(Stdio::null()).output() {
            // 126 — окно закрыли; 127 — нет прав или некому показать окно.
            match o.status.code() {
                Some(126) => return Outcome::Cancelled,
                Some(127) if o.stdout.is_empty() => {
                    if !no_agent(&String::from_utf8_lossy(&o.stderr)) {
                        return Outcome::Cancelled;
                    }
                }
                _ => return Outcome::Done(String::from_utf8_lossy(&o.stdout).into_owned()),
            }
        }
    }
    in_terminal(&bash, script).unwrap_or(Outcome::NoWay)
}

/// Окно пароля показать некому: агента polkit в этом сеансе нет.
fn no_agent(stderr: &str) -> bool {
    let e = stderr.to_ascii_lowercase();
    e.contains("authentication agent") || e.contains("error getting authority")
}

/// Терминалы и ключ «выполнить программу». Программа — всегда один путь без
/// пробелов, поэтому подходит и тем, кто ждёт команду одной строкой.
const TERMINALS: &[(&str, &[&str])] = &[
    ("x-terminal-emulator", &["-e"]),
    ("gnome-terminal", &["--wait", "--"]),
    ("ptyxis", &["--new-window", "--"]),
    ("kgx", &["-e"]),
    ("konsole", &["-e"]),
    ("xfce4-terminal", &["--disable-server", "-x"]),
    ("mate-terminal", &["--disable-factory", "-x"]),
    ("qterminal", &["-e"]),
    ("lxterminal", &["-e"]),
    ("tilix", &["-e"]),
    ("kitty", &[]),
    ("alacritty", &["-e"]),
    ("foot", &[]),
    ("ghostty", &["-e"]),
    ("wezterm", &["start", "--"]),
    ("st", &["-e"]),
    ("urxvt", &["-e"]),
    ("xterm", &["-e"]),
];

/// Обёртка в терминале: спросить пароль и выполнить скрипт. Скрипт и итог — в
/// папке, куда входит только сам пользователь; root в неё ничего не пишет.
const WRAP: &str = r#"#!/bin/bash
cd "$(dirname "$0")" || exit 1
touch started
trap 'echo end > done' EXIT
s=$(cat op.sh)
clear
printf '\n  wpx: %s\n\n' "$(cat title)"
{
  if command -v sudo >/dev/null && sudo -v; then sudo bash -c "$s"
  elif command -v doas >/dev/null; then doas bash -c "$s"
  else su root -c 'exec bash -c "$0"' "$s"; fi
} | tee out
"#;

fn in_terminal(bash: &Path, script: &str) -> Option<Outcome> {
    let base = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|p| p.is_dir()).unwrap_or_else(crate::config::data_dir);
    let dir = base.join(format!("wpx-op-{}", super::super::random_hex(12)));
    fs::DirBuilder::new().mode(0o700).create(&dir).ok()?;
    let put = |name: &str, text: &str, mode: u32| {
        use std::io::Write;
        fs::OpenOptions::new().write(true).create_new(true).mode(mode).open(dir.join(name)).and_then(|mut f| f.write_all(text.as_bytes()))
    };
    let title = crate::app::lang::tr("введите пароль администратора — wpx настроит движок и закроет это окно");
    let ready = put("op.sh", script, 0o600).and_then(|_| put("title", &title, 0o600)).and_then(|_| put("run.sh", &WRAP.replacen("/bin/bash", &bash.display().to_string(), 1), 0o700));
    let out = ready.ok().and_then(|_| TERMINALS.iter().find_map(|(term, args)| open_in(&which(term)?, args, &dir)));
    let _ = fs::remove_dir_all(&dir);
    out
}

/// Открыть терминал и дождаться итога. None — терминал не запустился.
fn open_in(term: &Path, args: &[&str], dir: &Path) -> Option<Outcome> {
    let mut child = Command::new(term).args(args).arg(dir.join("run.sh")).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn().ok()?;
    let t0 = Instant::now();
    // Терминал может отдать работу уже открытому окну и выйти сам, поэтому
    // ждём не процесс, а отметки обёртки.
    while !dir.join("done").exists() {
        std::thread::sleep(Duration::from_millis(200));
        let wait = if dir.join("started").exists() { 600 } else { 8 };
        if t0.elapsed() > Duration::from_secs(wait) {
            let _ = child.kill();
            return (wait == 600).then_some(Outcome::Cancelled);
        }
    }
    let _ = child.try_wait();
    let text = fs::read_to_string(dir.join("out")).unwrap_or_default();
    Some(if text.contains('|') { Outcome::Done(text) } else { Outcome::Cancelled })
}

/// Как поставить пакет `pkg` в этой системе — для подсказки в ошибке.
pub fn install_hint(pkg: &str) -> String {
    [
        ("apt-get", "apt install"), ("dnf", "dnf install"), ("pacman", "pacman -S"), ("zypper", "zypper install"),
        ("xbps-install", "xbps-install"), ("apk", "apk add"), ("emerge", "emerge"), ("eopkg", "eopkg install"),
    ]
    .iter()
    .find(|(bin, _)| which(bin).is_some())
    .map(|(_, cmd)| format!("sudo {cmd} {pkg}"))
    .unwrap_or_else(|| format!("пакет {pkg}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tells_a_missing_agent_from_a_refusal() {
        assert!(no_agent("Error creating textual authentication agent: Error opening current controlling terminal for the process (`/dev/tty')"));
        assert!(no_agent("Error executing command as another user: No authentication agent found."));
        assert!(!no_agent("Error executing command as another user: Not authorized"));
    }

    #[test]
    fn helper_must_belong_to_root_only() {
        use std::os::unix::fs::PermissionsExt;
        let f = std::env::temp_dir().join(format!("wpx-helper-{}", std::process::id()));
        fs::write(&f, "").unwrap();
        fs::set_permissions(&f, fs::Permissions::from_mode(0o777)).unwrap();
        assert!(!trusted(&f) && !trusted(Path::new("/нет/такого")));
        assert!(trusted(Path::new("/bin/sh").canonicalize().unwrap().as_path()));
        let _ = fs::remove_file(&f);
    }

    /// Терминал может отдать работу и выйти — итог всё равно дождёмся. Вместо
    /// терминала — `env`, вместо sudo — ничего (скрипт без прав).
    #[test]
    fn waits_for_the_wrapper() {
        let dir = std::env::temp_dir().join(format!("wpx-elev-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("run.sh"), "cd \"$(dirname \"$0\")\"; touch started; (sleep 0.5; echo 'OK||' > out; echo end > done) &\n").unwrap();
        let sh = which("sh").unwrap();
        assert!(matches!(open_in(&sh, &[], &dir), Some(Outcome::Done(t)) if t.trim() == "OK||"));
        let _ = fs::remove_dir_all(&dir);
    }
}
