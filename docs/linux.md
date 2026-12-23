# wpx on Linux

Works on any x86-64 desktop distribution with glibc 2.35+ (Debian 12+, Ubuntu 22.04+, Fedora, openSUSE, Arch, Void,
Devuan, MX Linux, Artix, …) — with systemd or without it.

| Package | For |
|---|---|
| `.deb` | Debian, Ubuntu, Mint, MX Linux, Devuan |
| `.rpm` | Fedora and its relatives |
| `.AppImage` | everything else; if it complains about FUSE, run it with `--appimage-extract-and-run` |

Needed: `nftables`; `bash`; one way to ask for the administrator password — polkit, or a terminal with `sudo`, `doas`
or `su`. musl systems (Alpine) can run the engine, but not the wpx window.

**Run wpx as a regular user, without `sudo`.** It asks for the password itself, once per operation. Started as root it
refuses: settings and profiles would end up in root's folder.

## What gets installed

*Install engine* creates:

- `/opt/wpx/engine/` — `mihomo` (from the wpx package, verified by SHA-256), `config.yaml` (readable by root and you
  only: it holds VPN keys), `engine.log`, `rules.nft`;
- `/opt/wpx/lib.sh` — the functions every operation, the rollback and the boot use;
- a service:

| Init system | What wpx adds |
|---|---|
| systemd | `wpx-engine.service`, `wpx-firewall.service`, `wpx-watchdog.timer` |
| OpenRC | `/etc/init.d/wpx` in the `default` runlevel |
| runit | `/etc/sv/wpx` (or `/etc/runit/sv/wpx`), linked into the default runsvdir |
| dinit | `/etc/dinit.d/wpx` |
| SysV | `/etc/init.d/wpx` with links in `rc2.d`–`rc5.d` |

Without systemd the engine is watched by a small supervisor from `lib.sh`: it restarts mihomo when it dies and runs
self-healing once a minute.

*Remove engine* stops and deletes all of it, including the nftables table `inet wpx`.

## Kill switch and other rules (nftables)

Table `inet wpx`. The engine's own traffic carries the mark `6666` (`routing-mark` in the mihomo config) and passes;
so do loopback and the tunnel interface. Rules aren't tied to an adapter: moving from cable to Wi-Fi changes nothing.

- `dns` — queries to a DNS server past the tunnel (usually the router in `/etc/resolv.conf`) go to the engine instead,
  so names resolve through the tunnel on systems without systemd-resolved.
- `out` — direct DNS (53/853) and IPv6 past the tunnel are refused. With the kill switch only the local network and
  DHCP pass; everything else is refused.
- `guests` — the same for containers and virtual machines, whose traffic is forwarded rather than sent by the PC.

The kill switch comes up before the network at boot and stays when the engine stops or crashes. Compared with Windows:

| | Windows | Linux |
|---|---|---|
| TCP, UDP, DNS, IPv6, ping past the tunnel | blocked | blocked |
| Engine crashed or stopped | nothing leaves | nothing leaves |
| Before sign-in, while the network comes up | blocked | blocked |
| Containers and virtual machines | depends on their network type | blocked |
| wpx's own direct checks | allowed | blocked — use *Deep check* |

## AI tools in the terminal

*Rules → AI in the terminal* sends Claude Code, Codex, Gemini CLI, GitHub Copilot CLI, Cursor and OpenCode through any
profile, direct, or nowhere. A process name isn't enough on Linux — the native Claude Code binary is called after its
version (`…/claude/versions/2.1.0`), and tools written in Node are just `node` — so the rule matches the process name,
the install folder and the service's own sites. Programs such a tool starts (`git`, `npm`, `curl`) follow your other
rules.

## The notch

The notch window needs to place itself at a screen edge and let clicks through. Wayland does not allow either, so on
Linux wpx starts through XWayland by default (`GDK_BACKEND=x11`), or natively if there is no X server at all. To force
native Wayland set `WPX_WAYLAND=1` — the main window works, the notch may stay in the middle of the screen. wpx also
sets `WEBKIT_DISABLE_DMABUF_RENDERER=1` (avoids a blank window on some GPUs) unless you set it yourself.

## Differences from Windows

- No `.lnk` shortcuts: drag `.desktop` files, programs or folders. Steam games are found in `~/.steam`,
  `~/.local/share/Steam` and the Flatpak location.
- Program icons are shown only when a `.desktop` file points to a `.png`.
- The *direct exit* check in the guard is replaced by **Deep check** (see [security](security.md)).
- Secrets are encrypted with a per-user key file instead of DPAPI.

## Troubleshooting

```bash
systemctl status wpx-engine wpx-firewall   # with systemd
sudo bash /opt/wpx/lib.sh active && echo running   # without it
sudo nft list table inet wpx
sudo tail -n 50 /opt/wpx/engine/engine.log
```

Ran wpx with `sudo` before? Its files may belong to root now: `sudo chown -R $USER: ~/.local/share/wpx`. Profiles made
that way are in `/root/.local/share/wpx`; wpx prints how to take them over when started with `sudo`.
