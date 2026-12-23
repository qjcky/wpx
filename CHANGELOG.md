# Changelog

## 0.1.5

**Protocols**

- **AmneziaWG 3.1** on your servers: encrypted headers, random packet sizes and timings. wpx ran the 3.1 server but only
  with 2.0 settings, and dropped the new keys when importing a config from AmneziaVPN 5. New installs use 3.1. For a
  server you already have: update wpx on all your PCs first, then tick 3.1 in *Change VPN* and hand guests a new QR code —
  older versions of wpx and of the AmneziaWG apps can't connect to it.
- Import **AnyTLS** (`anytls://`) and **TrustTunnel** (`tt://`, over HTTP/2 and HTTP/3; the server certificate from the link
  is pinned).
- Import **Cloudflare WARP over MASQUE**: `config.json` from usque. A spare way out that doesn't depend on your server.
  Not yet tried against Cloudflare itself.
- After keys or the cover site change on a server, cascades to it are rebuilt; they used to keep the old ones.

**Rules**

- The list is grouped by path, so you see what goes through each profile; "in order" shows the order rules are checked
  in. Details open on click. Duplicates and rules that never fire are marked, with a button to move them up.
- Pick several apps or sites at once, or paste a whole list of sites. The suggestions show what is already covered and by
  which rule. Changes wait in one bar at the bottom and are checked on their own.
- **AI in the terminal**: Claude Code, Codex, Gemini CLI, GitHub Copilot CLI, Cursor and OpenCode through any profile with
  one click — by process, install folder and the service's sites, so signing in and working use one address.
- "…and its helpers" takes only the same program or publisher. It used to take anything an app had ever launched, and
  even strangers that got a reused process number: Path of Building and Discord's helper ended up under ChatGPT, and every
  `curl` and `ffmpeg` on the PC went through its proxy. Other programs are now listed to choose from.
- "…and what it loads" no longer learns ads and trackers.

**Linux**

- Any distribution: OpenRC, runit, SysV and dinit besides systemd; SELinux (on Fedora the engine could not start at all);
  an `.rpm` package.
- No `sudo`: if there is no polkit agent (sway, i3), a terminal asks for the password. wpx said "cancelled in the
  confirmation window" although there was no window. Started as root, wpx explains why not and how to take over profiles.
- The tunnel comes up when the system asks the router for DNS (Debian, Arch) — it used to roll back.
- The kill switch holds containers and virtual machines, works on any adapter and is up before the network at boot.
- Apps appear in the rule picker (only `.exe` files did). A missing tray no longer stops wpx from starting.
- The engine config with VPN keys is no longer readable by other users of the PC.

**Protection**

- Ping no longer goes out from the PC's real address when all traffic goes through the profile (Windows and Linux).
- A failed "Apply" brings the kill switch back as it was; it used to stay off until the next "Apply".
- Windows: `::1` works with the engine on — some installers (Armoury Crate) failed because of it.
- A network adapter that no longer exists is replaced before the engine starts, instead of a rollback with no reason.
- Servers: *Maintenance* shows the Linux kernel hole CVE-2026-98432 (remote break-in over TCP) and covers it.
- VLESS and Trojan look like Firefox 148 instead of Chrome 133, whose handshake Russian filters slow down.
- mihomo 1.19.35.

**Cascades and servers**

- Cascade to a final server without a VPN: wpx installs on it what goes through a pipe — VLESS+Reality, Hysteria2 and,
  where the server can run it, AmneziaWG (through a jump if needed) — and builds the path in one go, instead of
  stopping with "install the VPN first". Only the final server is marked "VPN not installed" in the dialog: the first
  hop and the middle one just forward traffic.
- A server that stopped opening directly (its address got filtered after it was added) is reached through another of
  your servers, with the same host key check. The install dialog says which way wpx goes to the server.
- AmneziaWG could silently drop out of a cascade: the pipe for it was laid, but the path had no key of its own and the
  cascade log said nothing. Now the log says so, and running "Cascade" again issues the key.
- Adding a server that doesn't open through the chosen jump: instead of "the jump got no answer in 15 s", wpx looks
  from the jump and says what it sees ("ping passes, connections don't — filtered on the way"), and for an IPv4 address
  suggests adding the server by its IPv6, which is filtered from Russia less often.

## 0.1.4

- Rules for whole zones: type ".io", ".ai" or ".ru" in the rule search → "the whole zone", then any route — direct, a VPN,
  a cascade or a proxy. Zones also work inside your own sets.
- "…and what it loads" no longer learns shared and background domains (Google, Microsoft, ad networks, browser
  extensions): x.com had pulled all of google.com into the tunnel.
- The Discord set took the Riot launcher (and anything else on Cloudflare or Google Cloud) along with it: its subnet
  list from itdoginfo also holds all of Cloudflare and big parts of Google Cloud. The set now uses only Discord's own
  networks, built into wpx; Discord's domains (voice included) are unchanged.
- Rules: tick several site rules → "into a set…" — the sites and what they load become one rule of a new or existing
  set of your own, with the same route.
- Cascades find their path. You set the first hop and the final server; before laying a pipe wpx checks from the
  first hop that the next server answers and the path holds (TCP over IPv4 and the server's IPv6, its SSH key must
  match, then about half a minute of steadiness — some filters let traffic through in waves). If IPv4 is filtered and
  IPv6 holds, the pipe goes over IPv6; if the direct path doesn't hold, wpx picks a middle one among your servers and
  says so: "PC → first hop → middle → final".
- Adding a server this PC can't reach directly: wpx finds one of your servers the path holds from and connects
  through it. Servers can be added by IPv6 address.
- Where it breaks: a step "entry → server" (both addresses, steadiness), and "it answers ping, but connections reach
  it from nowhere — looks like a block at the server's provider" with a note for the host.
- A cascade profile ("X via cascade") holds only paths through entries; the direct path to the server stays in its
  own profile (set it as the reserve profile if you want a fallback).
- "Profile on this PC" for a server reachable only through a jump no longer makes a direct profile that can't work.
- Self-healing no longer reports Hysteria2 port hopping as restarted right after installation.
- Profiles: "Take out of use" for the active profile (⋯). When no profile responds there is nothing to switch to, and
  the active profile, its server and its cascade couldn't be removed; now the engine stops, the PC is left without an
  active profile (direct internet, or none with the kill switch) and all of them can be removed. Start and Restart ask
  for an active profile first.
- Windows: an engine stopped by hand stays stopped after a reboot, as the Stop dialog says (Linux already did this).

## 0.1.3

- Your servers: self-healing on the server — every minute it checks wpx's services (containers, listening ports, the
  AmneziaWG interface and Docker's rule for its port, Hysteria2 port hopping) and restarts what fell; after five
  restarts in an hour it backs off. What it did is shown on the server card, in Maintenance and in "Where it breaks".
  Turned on with VPN or a cascade; on existing servers "Edit VPN" (or "Cascade" again for an entry without its own
  VPN) turns it on.
- AmneziaWG on the server: the container had too little memory (100 MB), and under steady traffic the kernel killed
  amneziawg-go while the container kept "running" — AWG was down until a manual restart. Now 384 MB with a Go memory
  limit, and the container restarts itself when its interface is gone.
- Where it breaks: says when AmneziaWG was killed for memory; no longer reports this PC's keys as missing while the
  interface is down; one piece of advice per action.

## 0.1.2

- Rules: tick several rules and change their route at once ("N selected → route through…").
- "…and everything it launches" and "…and what it loads" learn only addresses that don't open directly. Russian zones
  (.ru, .su, .рф), Windows and certificate service domains and sites with a "direct" rule are never added; a removed
  item doesn't come back; such sites learned by earlier versions are cleaned up on start.
- Share: connecting through a cascade entry is an explicit choice ("How the person will connect").
- Where it breaks: checks that AmneziaWG on the server really accepts traffic (interface up, Docker's rule for its
  port in place) and that this PC's AmneziaWG keys are on the server; the fix is restarting VPN with the same keys.

## 0.1.1

- Your servers: if a path through a cascade entry has no AmneziaWG key of its own yet (cascades made before 0.1.0),
  the route now says so and how to fix it — run *Cascade* again; the pipe stays, only the key is added on the exit.
- Maintenance shows fresh server facts right after installing VPN or a cascade (sing-box version, ports, updates).
- The route line on a server card no longer takes up 150 px of empty space.
- Release checksums (`SHA256SUMS-*.txt`) list plain file names on Windows too.

## 0.1.0 — first public version

- Whole-PC tunnel on mihomo (TUN) with kill switch and transactional, self-rolling-back changes.
- Engine shipped with wpx (pinned mihomo v1.19.33, SHA-256 verified on install), one-click install and removal.
- Profiles from links (VLESS/XHTTP + Reality, Hysteria2, Trojan, Shadowsocks, AmneziaWG, HTTP(S), SOCKS5), cascades,
  routes, reserve profile, fixed exit IPs.
- Rules per app / site / set, "…and everything it launches" with live updates, game mode with login redirect.
- Own servers over SSH: VLESS + Reality, Hysteria2, AmneziaWG, XHTTP + Reality, MTProxy; firewall, cascades,
  guests, one-click move, core updates.
- Notch at any screen edge or corner, drag-and-drop, themes, streamer mode, Russian and English.
- Windows and Linux (systemd, polkit, nftables); signed auto-updates from GitHub Releases.
