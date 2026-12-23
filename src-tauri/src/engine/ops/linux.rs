//! Linux: транзакции на bash. Права — `elevate` (окно polkit, без него —
//! sudo в терминале) → скрипт (аргументом; итог — последней строкой вывода, в
//! папку пользователя от root ничего не пишется) → страховка с отменой.
//! Движок — служба `wpx-engine`: systemd, а где его нет (OpenRC, runit, SysV,
//! dinit) — свой надзор; всё это — `lib.sh`, он же лежит в /opt/wpx. Правила
//! (прямой DNS и IPv6 мимо туннеля, kill switch) — таблица nftables `inet
//! wpx`. Свой трафик mihomo помечает (`routing-mark`), по этой метке правила
//! его пропускают.

use std::path::Path;

use super::ApplyResult;
use crate::config::{self, EngineKind, EngineLoc, WPX_DIR, WPX_ROOT};
use crate::engine::netcfg::{NetSettings, ROUTING_MARK};

mod elevate;

/// Службы, загрузка ПК, правила, страховка — функции для скриптов ниже.
const LIB: &str = include_str!("linux/lib.sh");

/// Значение в одинарных кавычках для bash.
fn q(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

struct Tx {
    /// Проверки до изменений (`fail КОД` — ничего не тронуто).
    pre: String,
    /// Изменения (`set -e`: первая ошибка — отмена).
    mutate: String,
    /// Отмена (None — без страховки).
    undo: Option<String>,
    /// Минут до срабатывания страховки.
    guard_min: u32,
    /// Проверять туннель после изменений.
    verify: bool,
}

/// Порт DNS движка (`dns.listen` в конфиге).
const DNS_PORT: u16 = 1053;

/// Таблица nftables `inet wpx` — то же, что правила брандмауэра Windows:
/// прямой DNS и IPv6 мимо туннеля закрыты; kill switch — закрыто всё мимо
/// туннеля, кроме локальной сети, DHCP и NDP. mihomo проходит по метке.
///
/// - `dns`: система спрашивает DNS у роутера (`resolv.conf` без
///   systemd-resolved — Debian, Arch), а локальная сеть идёт мимо туннеля —
///   такие запросы заворачиваем в сам движок, иначе имён не было бы вовсе.
///   Адрес у них после этого — 127.0.0.1, а адаптер ядро до конца цепочки
///   помнит прежний: в `out` их пропускает отдельная строка.
/// - `guests`: контейнеры и виртуальные машины ходят через цепочку forward —
///   без неё kill switch их не держал бы.
///
/// К адаптеру правила не привязаны: кабель сменился на Wi-Fi — защита та же.
/// `reject`, а не `drop`: программа сразу пробует другой путь, а не ждёт.
pub(super) fn nft_rules(n: &NetSettings) -> String {
    // Имя уже проверено (netcfg::valid_tun); здесь — ещё раз: строка уходит в
    // nft от root, лишнее (кавычки, перевод строки) — прочь.
    let tun: String = n.tun_device.chars().filter(|c| c.is_ascii_alphanumeric() || "_.-".contains(*c)).collect();
    let v6_local = "    icmpv6 type { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert } return\n    ip6 daddr { fe80::/10, fc00::/7, ff00::/8 } return\n";
    let v6 = format!("{}    meta nfproto ipv6 reject\n", if n.ipv6 == "tunnel" { v6_local } else { "" });
    let (mut ks, mut ks_fwd) = (String::new(), String::new());
    if n.kill_switch {
        let lan: Vec<String> = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "224.0.0.0/4", "255.255.255.255"]
            .iter()
            .map(|s| s.to_string())
            .chain(n.lan.iter().map(|c| c.trim()).filter(|c| crate::engine::netcfg::valid_cidr(c)).map(String::from))
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect();
        let lan = format!("    ip daddr {{ {} }} return\n", lan.join(", "));
        ks = format!("{lan}    udp sport 68 udp dport 67 return\n    reject\n");
        ks_fwd = format!("{lan}    reject\n");
    }
    format!(
        r#"table inet wpx
delete table inet wpx
table inet wpx {{
  chain dns {{
    type nat hook output priority -100; policy accept;
    meta mark {ROUTING_MARK} return
    oifname {{ "lo", "{tun}" }} return
    meta nfproto ipv4 udp dport 53 redirect to :{DNS_PORT}
    meta nfproto ipv4 tcp dport 53 redirect to :{DNS_PORT}
  }}
  chain out {{
    type filter hook output priority 0; policy accept;
    meta mark {ROUTING_MARK} return
    oifname {{ "lo", "{tun}" }} return
    ip daddr 127.0.0.0/8 return
    udp dport {{ 53, 853 }} reject
    tcp dport {{ 53, 853 }} reject
{v6}{ks}  }}
  chain guests {{
    type filter hook forward priority 0; policy accept;
    iifname "{tun}" return
    oifname "{tun}" return
{v6}{ks_fwd}  }}
}}
"#
    )
}

/// Скопировать файл в папку движка и проверить уже копию (её пользователь
/// подменить не может): не совпал хэш — копия удаляется, транзакция падает.
fn copy_verified(src: &str, dst: &str, hash: &str, err: &str) -> String {
    format!(
        "  cp -f -- {s} {n}\n  [ \"$(sha256sum {n} | cut -d' ' -f1 | tr a-f A-F)\" = {h} ] || {{ rm -f {n}; fail {e}; }}\n  mv -f {n} {d}\n",
        s = q(src),
        n = q(&format!("{dst}.new")),
        d = q(dst),
        h = q(hash),
        e = q(err),
    )
}

/// Записать текст в файл (heredoc с кавычками — без подстановок).
fn write_file(path: &str, text: &str) -> String {
    format!("  cat > {} <<'WPX_EOF'\n{}WPX_EOF\n", q(path), if text.ends_with('\n') { text.to_string() } else { format!("{text}\n") })
}

/// Конфиг — с паролями и ключами VPN: читают root и тот, кто ставил движок
/// (окно wpx сверяет по нему правила), остальным на этом ПК он не виден.
fn config_mode() -> String {
    format!("  chown root:\"$(id -g {uid})\" {d}/config.yaml\n  chmod 640 {d}/config.yaml\n", uid = elevate::uid(), d = WPX_DIR)
}

/// Домашняя папка mihomo (`home`): пишет туда только он сам (root). Папок
/// пользователя внутри быть не должно — mihomo проверяет пути лишь по тексту,
/// и символическая ссылка в такой папке пустила бы его запись куда угодно;
/// прежние папки правил убираем (`rm -rf` ссылки не раскрывает), кэш
/// скачанных списков переносим.
fn home_block() -> String {
    format!(
        "  install -d -m 755 {d}/home\n  if [ -d {d}/rules ] && [ ! -L {d}/rules ] && [ ! -e {d}/home/rules ]; then mv {d}/rules {d}/home/rules; fi\n  rm -rf {d}/home/user {d}/user {d}/rules {d}/watchdog.sh\n",
        d = WPX_DIR,
    )
}

/// Правила nftables: файл (его же поднимает загрузка ПК) и сразу в ядро.
fn rules_block(n: &NetSettings) -> String {
    format!("{}  fw_load || fail E_NFT\n", write_file(&format!("{WPX_DIR}/rules.nft"), &nft_rules(n)))
}

fn restart_block() -> String {
    format!(
        "  rm -f {d}/wpx-stopped\n  l={d}/engine.log; if [ -f $l ] && [ $(stat -c %s $l) -gt 5242880 ]; then mv -f $l $l.old; fi\n  eng restart\n",
        d = WPX_DIR
    )
}

fn script(tx: &Tx) -> String {
    format!(
        r#"# wpx: engine setup
set -u
umask 022
mkdir -p {root}
cat > {root}/lib.sh.new <<'WPX_LIB'
{LIB}WPX_LIB
mv -f {root}/lib.sh.new {root}/lib.sh
. {root}/lib.sh
INFOF=$(mktemp); ERRF=$(mktemp)
fail() {{ printf '%s' "$1" > "$ERRF"; exit 1; }}
test_tunnel() {{
  for i in $(seq 0 19); do
    sleep 3
    if [ "$i" -ge 3 ] && ! eng active; then return 1; fi
    online && return 0
  done
  return 1
}}
log_tail() {{ tail -n 12 "$LOG" 2>/dev/null | tr '\n' ' ' | tr '|' '/'; }}
have nft || {{ echo "ERR||E_NO_NFT"; exit 0; }}
mkdir -p "$D" && touch "$D/wpx-maint"
( set -e
{pre}
); rc=$?
if [ $rc -ne 0 ]; then rm -f "$D/wpx-maint"; echo "ERR||$(cat "$ERRF")"; exit 0; fi
guarded={guarded}
if [ $guarded = 1 ]; then
  cat > {root}/rollback.sh <<'WPX_UNDO'
. {root}/lib.sh
set +e
{undo}guard_off
rm -f {d}/wpx-maint
WPX_UNDO
  chmod 700 {root}/rollback.sh
  guard_on {gmin} || true
fi
out=OK; msg=''
( set -e
{mutate}
); rc=$?
if [ $rc -eq 0 ]; then
  if [ {verify} = 1 ] && ! test_tunnel; then
    msg="LOG:$(log_tail)"
    if [ $guarded = 1 ]; then bash {root}/rollback.sh >/dev/null 2>&1; out=ROLLEDBACK; else out=NOTUNNEL; fi
  fi
else
  m=$(cat "$ERRF"); [ -z "$m" ] && m=E_FAILED
  if [ $guarded = 1 ]; then bash {root}/rollback.sh >/dev/null 2>&1; out=ROLLEDBACK; else out=ERR; fi
  msg="$m"
fi
guard_off
rm -f "$D/wpx-maint" "$ERRF"
echo "$out|$(cat "$INFOF" 2>/dev/null)|$msg"
rm -f "$INFOF"
"#,
        d = WPX_DIR,
        root = WPX_ROOT,
        pre = tx.pre,
        mutate = tx.mutate,
        undo = tx.undo.as_deref().unwrap_or(""),
        guarded = u8::from(tx.undo.is_some()),
        gmin = tx.guard_min.max(2),
        verify = u8::from(tx.verify),
    )
}

/// Права администратора → скрипт → итог из последней строки вывода.
fn run(tx: Tx) -> ApplyResult {
    if config::LAB {
        return ApplyResult::fail(super::LAB_OFF);
    }
    let mut r = match elevate::run(&script(&tx)) {
        elevate::Outcome::Done(text) => super::outcome(&text, false),
        elevate::Outcome::Cancelled => super::outcome("", true),
        elevate::Outcome::NoWay => ApplyResult::fail(format!("Ничего не изменено: {}", super::humanize("E_NO_AGENT"))),
    };
    if r.message.ends_with(&super::humanize("E_NO_NFT")) {
        r.message = format!("{}: {}", r.message, elevate::install_hint("nftables"));
    }
    r
}

// ─── Транзакции ──────────────────────────────────────────────────

/// Служба, загрузка ПК, правила и права — по устройству этой версии. Kill
/// switch — как задан в `n`.
fn setup(n: &NetSettings) -> String {
    format!("{}{}{}  svc_install\n", config_mode(), home_block(), rules_block(n))
}

/// То же при перезапуске и обновлении движка, не только при «Применить». Kill
/// switch — как сейчас в системе: сохранённый, но не применённый переключатель
/// здесь не включаем и не выключаем.
fn migrate(n: &NetSettings) -> String {
    let on = std::fs::read_to_string(format!("{WPX_DIR}/rules.nft")).is_ok_and(|t| t.contains("dport 67 return"));
    setup(&NetSettings { kill_switch: on, ..n.clone() })
}

fn copy_engine(src: &Path, sha: &str) -> String {
    format!(
        "{}  chmod 755 {d}/mihomo\n  if have chcon; then chcon -t bin_t {d}/mihomo 2>/dev/null || true; fi\n",
        copy_verified(&src.to_string_lossy(), &format!("{WPX_DIR}/mihomo"), sha, "E_MIHOMO_HASH"),
        d = WPX_DIR
    )
}

fn copy_config(staged: &Path, hash: &str) -> String {
    copy_verified(&staged.to_string_lossy(), &format!("{WPX_DIR}/config.yaml"), hash, "E_CANDIDATE_CHANGED")
}

fn installed() -> String {
    format!("  [ -f {WPX_DIR}/wpx-active ] || fail E_NOT_INSTALLED\n")
}

fn tx_install(staged: &Path, hash: &str, src: &Path, sha: &str, n: &NetSettings) -> Tx {
    let mutate = format!(
        "  install -d -m 755 {root} {d}\n{engine}{config}{setup}  svc_boot on\n  echo wpx > {d}/wpx-active\n  rm -f {d}/wpx-stopped\n  eng restart\n",
        root = WPX_ROOT,
        d = WPX_DIR,
        engine = copy_engine(src, sha),
        config = copy_config(staged, hash),
        setup = setup(n),
    );
    let pre = format!("  [ -f {} ] || fail E_NO_MIHOMO\n", q(&src.to_string_lossy()));
    let undo = format!("rm -f {WPX_DIR}/wpx-active\nsvc_remove\n");
    Tx { pre, mutate, undo: Some(undo), guard_min: 5, verify: true }
}

fn tx_apply(staged: &Path, hash: &str, n: &NetSettings) -> Tx {
    let mutate = format!(
        "  cp -pf {d}/config.yaml {d}/config.prev.yaml\n  cp -pf {d}/rules.nft {d}/rules.prev.nft\n{config}{setup}{restart}",
        d = WPX_DIR,
        config = copy_config(staged, hash),
        setup = setup(n),
        restart = restart_block(),
    );
    // Откат — как было: и конфиг, и правила. Был включён kill switch —
    // остаётся включён: молча снять его значило бы открыть утечку.
    let undo = format!("cp -pf {d}/config.prev.yaml {d}/config.yaml\ncp -pf {d}/rules.prev.nft {d}/rules.nft\nfw_load\neng restart\n", d = WPX_DIR);
    Tx { pre: installed(), mutate, undo: Some(undo), guard_min: 4, verify: true }
}

/// `migrate` — перевод на устройство этой версии (см. migrate).
fn tx_restart(loc: &EngineLoc, migrate: &str) -> Tx {
    let mutate = match loc.kind {
        EngineKind::Wpx => format!("{migrate}{}", restart_block()),
        EngineKind::Missing => "  fail E_NOT_INSTALLED\n".into(),
    };
    Tx { pre: String::new(), mutate, undo: Some("eng restart\n".into()), guard_min: 3, verify: true }
}

fn tx_start() -> Tx {
    Tx { pre: installed(), mutate: format!("  rm -f {WPX_DIR}/wpx-stopped\n  eng start\n"), undo: None, guard_min: 0, verify: true }
}

fn tx_stop() -> Tx {
    // Метка «остановлен вручную» — ни самовосстановление, ни загрузка ПК
    // движок не поднимут. Kill switch, если он включён, остаётся.
    Tx { pre: String::new(), mutate: format!("  touch {WPX_DIR}/wpx-stopped\n  eng stop\n  fw_idle\n"), undo: None, guard_min: 0, verify: false }
}

fn tx_boot(on: bool) -> Tx {
    Tx { pre: installed(), mutate: format!("  svc_boot {}\n", if on { "on" } else { "off" }), undo: None, guard_min: 0, verify: false }
}

fn tx_heal(on: bool) -> Tx {
    Tx { pre: installed(), mutate: format!("  if sysd; then units_write; systemctl daemon-reload; fi\n  svc_heal {}\n", if on { "on" } else { "off" }), undo: None, guard_min: 0, verify: false }
}

/// Движок останавливается на ~15 с: прямые подключения и DNS мимо туннеля
/// должны НЕ пройти. Первые звенья при включённом kill switch не проверяются:
/// root без метки движка kill switch не пропустит — проверка соврала бы.
fn tx_deep(n: &NetSettings, hops: &[(String, u16)]) -> Tx {
    let list: Vec<String> = hops.iter().map(|(s, p)| q(&format!("{s}:{p}"))).collect();
    let mutate = format!(
        r#"  eng stop; sleep 2
  P() {{ timeout 3 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null && echo true || echo false; }}
  d1=$(P 1.1.1.1 443); d2=$(P 8.8.8.8 443); v6=$(P 2606:4700:4700::1111 443)
  dns=false; if have dig; then dig +short +time=2 +tries=1 @8.8.8.8 example.com 2>/dev/null | grep -Eq '^[0-9]+([.][0-9]+){{3}}$' && dns=true; fi
  hops=''; px=null
  if [ {ks} = 0 ]; then
    for h in {list}; do s=${{h%:*}}; p=${{h##*:}}; ok=$(P "$s" "$p"); hops="$hops${{hops:+,}}{{\"s\":\"$s\",\"p\":$p,\"ok\":$ok}}"; [ "$ok" = true ] && px=true; done
    [ -n "$hops" ] && [ "$px" = null ] && px=false
  fi
  eng start
  printf '{{"direct1":%s,"direct2":%s,"ipv6":%s,"dns":%s,"proxy":%s,"hops":[%s]}}' "$d1" "$d2" "$v6" "$dns" "$px" "$hops" > "$INFOF"
"#,
        ks = u8::from(n.kill_switch),
        list = if list.is_empty() { "''".into() } else { list.join(" ") },
    );
    Tx { pre: String::new(), mutate, undo: Some("eng start\n".into()), guard_min: 3, verify: true }
}

fn tx_uninstall() -> Tx {
    // Функции уже в памяти — папку можно удалять вместе с lib.sh.
    Tx { pre: String::new(), mutate: format!("  svc_remove\n  rm -rf {WPX_ROOT}\n"), undo: None, guard_min: 0, verify: false }
}

fn tx_update_engine(src: &Path, sha: &str, migrate: &str) -> Tx {
    let mutate = format!(
        "  eng stop\n  cp -pf {d}/mihomo {d}/mihomo.prev\n{engine}{migrate}  eng start\n",
        d = WPX_DIR,
        engine = copy_engine(src, sha),
    );
    let undo = format!("eng stop\ncp -pf {d}/mihomo.prev {d}/mihomo\neng start\n", d = WPX_DIR);
    Tx { pre: String::new(), mutate, undo: Some(undo), guard_min: 4, verify: true }
}

// ─── Вход из mod.rs ──────────────────────────────────────────────

pub(super) fn install(staged: &Path, hash: &str, src: &Path, sha: &str, n: &NetSettings) -> ApplyResult {
    run(tx_install(staged, hash, src, sha, n))
}

pub(super) fn apply(staged: &Path, hash: &str, n: &NetSettings) -> ApplyResult {
    run(tx_apply(staged, hash, n))
}

pub(super) fn restart(loc: &EngineLoc) -> ApplyResult {
    run(tx_restart(loc, &migrate(&crate::engine::netcfg::load())))
}

pub(super) fn start(_loc: &EngineLoc) -> ApplyResult {
    run(tx_start())
}

pub(super) fn stop(_loc: &EngineLoc) -> ApplyResult {
    run(tx_stop())
}

pub(super) fn set_boot(on: bool) -> ApplyResult {
    run(tx_boot(on))
}

pub(super) fn set_heal(on: bool) -> ApplyResult {
    run(tx_heal(on))
}

pub(super) fn deep_test(_loc: &EngineLoc, hops: &[(String, u16)]) -> ApplyResult {
    run(tx_deep(&crate::engine::netcfg::load(), hops))
}

pub(super) fn uninstall() -> ApplyResult {
    run(tx_uninstall())
}

pub(super) fn update_engine(src: &Path, sha: &str) -> ApplyResult {
    run(tx_update_engine(src, sha, &migrate(&crate::engine::netcfg::load())))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all() -> Vec<(&'static str, Tx)> {
        let st = Path::new("/home/u/.local/share/wpx/staged/config.yaml");
        let src = Path::new("/usr/bin/wpx-mihomo");
        let ks = NetSettings { kill_switch: true, interface: "eth0".into(), ..NetSettings::default() };
        vec![
            ("install", tx_install(st, "AB", src, "CD", &ks)),
            ("apply", tx_apply(st, "AB", &ks)),
            ("restart", tx_restart(&config::wpx(), &migrate(&ks))),
            ("start", tx_start()),
            ("stop", tx_stop()),
            ("boot_on", tx_boot(true)),
            ("boot_off", tx_boot(false)),
            ("heal_on", tx_heal(true)),
            ("heal_off", tx_heal(false)),
            ("deep", tx_deep(&ks, &[("1.2.3.4".into(), 443)])),
            ("uninstall", tx_uninstall()),
            ("update_engine", tx_update_engine(src, "CD", &migrate(&ks))),
        ]
    }

    #[test]
    fn scripts_are_valid_bash() {
        assert!(!LIB.contains("WPX_LIB") && !LIB.contains("\r"), "lib.sh");
        // `bash -n` проверяет синтаксис, ничего не выполняя.
        for (name, tx) in all() {
            let s = script(&tx);
            let out = std::process::Command::new("bash").arg("-n").arg("-c").arg(&s).output().expect("bash");
            assert!(out.status.success(), "{name}: {}", String::from_utf8_lossy(&out.stderr));
            assert!(!s.contains("WPX_EOF\nWPX_EOF"), "{name}: пустой heredoc");
        }
    }

    #[test]
    fn nft_rules_shape() {
        let n = NetSettings { kill_switch: true, tun_device: "wpx".into(), ipv6: "tunnel".into(), ..NetSettings::default() };
        let r = nft_rules(&n);
        assert!(r.starts_with("table inet wpx\ndelete table inet wpx\n"));
        assert_eq!(r.matches(&format!("meta mark {ROUTING_MARK} return")).count(), 2);
        assert!(r.contains("udp dport 53 redirect to :1053"));
        // Kill switch держит и свой трафик, и контейнеры с виртуалками.
        assert_eq!(r.matches("\n    reject\n  }").count(), 2, "{r}");
        // Локальный IPv6 (соседи по сети) — мимо туннеля, как и в маршрутах TUN.
        assert!(r.contains("ip6 daddr { fe80::/10"));
        let off = nft_rules(&NetSettings { kill_switch: false, ..n.clone() });
        assert!(!off.contains("\n    reject\n") && !off.contains("dport 67 return"));
        assert!(!nft_rules(&NetSettings { ipv6: "block".into(), ..n.clone() }).contains("ip6 daddr"));
        // Служебные слова nft (fwd, dup, map…) именем цепочки быть не могут.
        let chains: Vec<&str> = r.lines().filter_map(|l| l.trim().strip_prefix("chain ")).map(|l| l.trim_end_matches(" {")).collect();
        assert_eq!(chains, ["dns", "out", "guests"]);
        // Где есть nft и права — проверяет он сам.
        let ok = std::process::Command::new("nft").args(["-c", "-f", "-"]).stdin(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).spawn();
        if let Ok(mut p) = ok {
            use std::io::Write;
            p.stdin.take().unwrap().write_all(nft_rules(&n).as_bytes()).unwrap();
            let e = String::from_utf8_lossy(&p.wait_with_output().unwrap().stderr).to_string();
            assert!(!e.contains("syntax error"), "{e}");
        }
    }

    /// Скрипты для проверки в контейнере с systemd: `WPX_T=<папка>` с
    /// `config.yaml` и `wpx-mihomo` → `install.sh`, `apply.sh`, `uninstall.sh`
    /// (без pkexec — запускать от root).
    #[test]
    #[ignore]
    fn dump_for_container() {
        use sha2::{Digest, Sha256};
        let dir = std::path::PathBuf::from(std::env::var("WPX_T").expect("WPX_T"));
        let h = |p: &Path| Sha256::digest(std::fs::read(p).unwrap()).iter().map(|b| format!("{b:02X}")).collect::<String>();
        let (cfg, bin) = (dir.join("config.yaml"), dir.join("wpx-mihomo"));
        let n = NetSettings { kill_switch: true, interface: "eth0".into(), tun_device: "wpx".into(), ipv6: "off".into(), ..NetSettings::default() };
        let w = |name: &str, tx: Tx| std::fs::write(dir.join(name), script(&tx)).unwrap();
        w("install.sh", tx_install(&cfg, &h(&cfg), &bin, &h(&bin), &n));
        w("apply.sh", tx_apply(&cfg, &h(&cfg), &NetSettings { kill_switch: false, ..n.clone() }));
        w("deep.sh", tx_deep(&n, &[]));
        w("uninstall.sh", tx_uninstall());
        w("bad.sh", tx_apply(&cfg, "0000", &n));
    }

    #[test]
    fn quoting() {
        assert_eq!(q("a'b"), r"'a'\''b'");
    }
}
