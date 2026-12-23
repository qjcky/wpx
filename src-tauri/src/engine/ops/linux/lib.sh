#!/bin/bash
# wpx: движок как служба на любом Linux. Этими функциями пользуются операции
# из окна (linux.rs), откат, самовосстановление и загрузка ПК; файл лежит в
# /opt/wpx/lib.sh, владелец — root.
#
# systemd — обычные службы. Другие системы запуска (OpenRC, runit, SysV,
# dinit) — свой надзор за процессом (supervise) и скрипт загрузки под них.
export LC_ALL=C PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/run/current-system/sw/bin
R=/opt/wpx
D=$R/engine
LOG=$D/engine.log
RUN=/run/wpx
UNITS=/etc/systemd/system

have() { command -v "$1" >/dev/null 2>&1; }
sysd() { [ -d /run/systemd/system ]; }

# ─── Правила nftables ───

# В правилах есть kill switch (строка про DHCP — только у него).
ks_on() { grep -q 'dport 67 return' $D/rules.nft 2>/dev/null; }
fw_load() { nft -f $D/rules.nft && mkdir -p $RUN && touch $RUN/fw; }
fw_drop() { nft delete table inet wpx 2>/dev/null || true; rm -f $RUN/fw; }
# Движок остановился: без kill switch блоки DNS и IPv6 уходят вместе с ним.
fw_idle() { if ! ks_on; then fw_drop; fi; }

# ─── Движок ───

# Движку нужен маршрут в сеть (иначе он не скачает списки правил). Ждём его
# сами, до 20 с: network-online.target у части систем не наступает минутами.
net_wait() {
  local _
  for _ in $(seq 40); do
    awk '$2 == "00000000" { found = 1 } END { exit !found }' /proc/net/route && return 0
    sleep 0.5
  done
  return 0
}

alive() { [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }

# Надзор без systemd: держит mihomo запущенным, раз в минуту — самовосстановление.
supervise() {
  mkdir -p $RUN
  echo $BASHPID > $RUN/sup.pid
  ( while sleep 60; do heal_check; done ) &
  local healer=$!
  trap 'kill $healer "$(cat $RUN/mihomo.pid 2>/dev/null)" 2>/dev/null; fw_idle; rm -f $RUN/sup.pid $RUN/mihomo.pid; exit 0' TERM INT
  while :; do
    fw_load
    net_wait
    $D/mihomo -d $D/home -f $D/config.yaml >> $LOG 2>&1 &
    echo $! > $RUN/mihomo.pid
    wait $!
    fw_idle
    sleep 5 & wait $!
  done
}

eng() { # start | stop | restart | active
  if sysd; then
    case $1 in active) systemctl is-active -q wpx-engine ;; *) systemctl "$1" wpx-engine ;; esac
    return
  fi
  case $1 in
    active) alive $RUN/mihomo.pid ;;
    start)
      if ! alive $RUN/sup.pid; then
        mkdir -p $RUN
        setsid bash $R/lib.sh supervise </dev/null >/dev/null 2>&1 &
        sleep 1
      fi ;;
    stop)
      if alive $RUN/sup.pid; then
        local p; p=$(cat $RUN/sup.pid)
        kill "$p"
        for _ in $(seq 50); do kill -0 "$p" 2>/dev/null || break; sleep 0.2; done
      fi ;;
    restart) eng stop; eng start ;;
  esac
}

# Интернет через туннель есть? (без curl — средствами bash)
online() {
  local host
  for host in www.gstatic.com cp.cloudflare.com; do
    if have curl; then
      [ "$(curl --noproxy '*' -s -o /dev/null -m 6 -w '%{http_code}' http://$host/generate_204)" = 204 ] && return 0
    else
      timeout 6 bash -c 'exec 3<>/dev/tcp/$0/80; printf "GET /generate_204 HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n" "$0" >&3; head -n 1 <&3' $host 2>/dev/null | grep -q ' 204' && return 0
    fi
  done
  return 1
}

# Самовосстановление: туннель лежит — перезапуск, не чаще раза в 5 минут.
heal_check() {
  [ "$(cat $D/wpx-heal 2>/dev/null)" = 1 ] || return 0
  if [ -f $D/wpx-stopped ] || [ -f $D/wpx-maint ] || [ ! -f $D/wpx-active ]; then return 0; fi
  online && return 0
  local now last
  now=$(date +%s)
  last=$(cat $D/heal-last 2>/dev/null || echo 0)
  [ $((now - last)) -lt 300 ] && return 0
  echo "$now" > $D/heal-last
  echo "$(date -Is) tunnel down - restarting the engine" >> $D/heal.log
  # Надзор не может перезапустить сам себя: хватит погасить mihomo.
  if sysd; then systemctl restart wpx-engine; else kill "$(cat $RUN/mihomo.pid 2>/dev/null)" 2>/dev/null; fi
}

# ─── Службы и загрузка ПК ───

units_write() {
  cat > $UNITS/wpx-engine.service <<'E'
[Unit]
Description=wpx engine (mihomo, TUN)
After=network.target wpx-firewall.service
ConditionPathExists=!/opt/wpx/engine/wpx-stopped

[Service]
Type=simple
ExecStartPre=-/bin/sh -c 'exec bash /opt/wpx/lib.sh before'
ExecStart=/bin/sh -c 'exec bash /opt/wpx/lib.sh run'
ExecStopPost=-/bin/sh -c 'exec bash /opt/wpx/lib.sh fw-idle'
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
E
  cat > $UNITS/wpx-firewall.service <<'E'
[Unit]
Description=wpx kill switch (nftables, before the network)
DefaultDependencies=no
Before=network-pre.target
Wants=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'exec bash /opt/wpx/lib.sh fw-boot'

[Install]
WantedBy=multi-user.target
E
  cat > $UNITS/wpx-watchdog.service <<'E'
[Unit]
Description=wpx watchdog
[Service]
Type=oneshot
ExecStart=/bin/sh -c 'exec bash /opt/wpx/lib.sh heal'
E
  cat > $UNITS/wpx-watchdog.timer <<'E'
[Unit]
Description=wpx watchdog (every minute)
[Timer]
OnBootSec=2min
OnUnitActiveSec=1min
[Install]
WantedBy=timers.target
E
}

init_kind() {
  if [ -d /run/openrc ]; then echo openrc
  elif [ -d /etc/runit/runsvdir ] || [ -d /etc/runit/sv ] || pidof runsvdir >/dev/null 2>&1; then echo runit
  elif have dinitctl; then echo dinit
  elif [ -d /etc/init.d ]; then echo sysv
  else echo none; fi
}

# Скрипт загрузки ПК: поднимает kill switch и, если включён автозапуск, движок.
boot_script() {
  local d
  case $(init_kind) in
    openrc)
      cat > /etc/init.d/wpx <<'E'
#!/sbin/openrc-run
description="wpx engine and kill switch"
depend() { need localmount; before net; }
start() { ebegin "Starting wpx"; /bin/sh -c 'exec bash /opt/wpx/lib.sh boot'; eend $?; }
stop() { ebegin "Stopping wpx"; /bin/sh -c 'exec bash /opt/wpx/lib.sh stop'; eend $?; }
E
      chmod 755 /etc/init.d/wpx
      rc-update -q add wpx default || true ;;
    runit)
      d=/etc/sv; [ -d /etc/runit/sv ] && d=/etc/runit/sv
      mkdir -p $d/wpx
      printf '#!/bin/sh\nbash /opt/wpx/lib.sh boot\nexec sleep infinity\n' > $d/wpx/run
      chmod 755 $d/wpx/run
      for s in /etc/runit/runsvdir/default /etc/service /var/service; do
        if [ -d $s ]; then ln -sfn $d/wpx $s/wpx; break; fi
      done ;;
    dinit)
      printf 'type = scripted\ncommand = /bin/sh -c "exec bash /opt/wpx/lib.sh boot"\nstop-command = /bin/sh -c "exec bash /opt/wpx/lib.sh stop"\n' > /etc/dinit.d/wpx
      dinitctl enable wpx >/dev/null 2>&1 || true ;;
    sysv)
      cat > /etc/init.d/wpx <<'E'
#!/bin/sh
### BEGIN INIT INFO
# Provides:          wpx
# Required-Start:    $local_fs
# Required-Stop:     $local_fs
# X-Start-Before:    $network
# Default-Start:     2 3 4 5
# Default-Stop:      0 1 6
# Short-Description: wpx engine and kill switch
### END INIT INFO
case "$1" in
  start) exec bash /opt/wpx/lib.sh boot ;;
  stop) exec bash /opt/wpx/lib.sh stop ;;
  restart|force-reload) bash /opt/wpx/lib.sh stop; exec bash /opt/wpx/lib.sh boot ;;
  status) bash /opt/wpx/lib.sh active && echo running || { echo stopped; exit 3; } ;;
esac
E
      chmod 755 /etc/init.d/wpx
      if have update-rc.d; then update-rc.d wpx defaults >/dev/null 2>&1 || true
      elif have chkconfig; then chkconfig --add wpx || true
      else for d in 2 3 4 5; do [ -d /etc/rc$d.d ] && ln -sf ../init.d/wpx /etc/rc$d.d/S20wpx; done; fi ;;
  esac
  return 0
}

svc_install() {
  if sysd; then
    units_write
    systemctl daemon-reload
    systemctl enable -q wpx-firewall
    systemctl restart wpx-firewall
  else
    boot_script
    if ks_on; then fw_load; fi
  fi
}

svc_boot() { # on | off
  if [ "$1" = on ]; then echo 1 > $D/wpx-boot; else echo 0 > $D/wpx-boot; fi
  if sysd; then if [ "$1" = on ]; then systemctl enable -q wpx-engine; else systemctl disable -q wpx-engine; fi; fi
}

svc_heal() { # on | off
  if [ "$1" = on ]; then echo 1 > $D/wpx-heal; else echo 0 > $D/wpx-heal; fi
  if sysd; then if [ "$1" = on ]; then systemctl enable --now -q wpx-watchdog.timer; else systemctl disable --now -q wpx-watchdog.timer 2>/dev/null || true; fi; fi
}

svc_remove() {
  local d
  if sysd; then
    for d in wpx-watchdog.timer wpx-watchdog wpx-engine wpx-firewall; do systemctl disable --now -q $d 2>/dev/null || true; done
    rm -f $UNITS/wpx-engine.service $UNITS/wpx-firewall.service $UNITS/wpx-watchdog.service $UNITS/wpx-watchdog.timer
    systemctl daemon-reload
  else
    eng stop || true
    # Операции идут с «set -e», а чего-то из этого в системе может не быть.
    if have rc-update; then rc-update -q del wpx default 2>/dev/null || true; fi
    if have dinitctl; then dinitctl disable wpx >/dev/null 2>&1 || true; fi
    rm -rf /etc/runit/runsvdir/default/wpx /etc/service/wpx /var/service/wpx /etc/sv/wpx /etc/runit/sv/wpx /etc/dinit.d/wpx /etc/init.d/wpx
    if have update-rc.d; then update-rc.d wpx remove >/dev/null 2>&1 || true; fi
    rm -f /etc/rc?.d/S20wpx
  fi
  fw_drop
  rm -rf $RUN
}

# ─── Страховка: откат через N минут, если операция не закончилась ───

guard_on() {
  guard_off
  if sysd; then
    systemd-run --quiet --unit=wpx-rollback --on-active="$1"min --timer-property=AccuracySec=1s bash $R/rollback.sh
  else
    echo $$ > $R/guard
    setsid bash -c "sleep $((60 * $1)); if [ \"\$(cat $R/guard 2>/dev/null)\" = $$ ]; then bash $R/rollback.sh; fi" </dev/null >/dev/null 2>&1 &
  fi
}
guard_off() {
  rm -f $R/guard
  if sysd; then systemctl stop wpx-rollback.timer 2>/dev/null || true; fi
}

# Запущен как программа (службой или скриптом загрузки), а не подключён.
if [ "${BASH_SOURCE[0]-}" = "$0" ]; then
  case ${1-} in
    before) fw_load; net_wait ;;
    # Журнал открываем сами: systemd под SELinux (Fedora, RHEL) в /opt не пишет.
    run) exec $D/mihomo -d $D/home -f $D/config.yaml >> $LOG 2>&1 ;;
    fw-idle) fw_idle ;;
    fw-boot) if ks_on; then fw_load; fi ;;
    heal) heal_check ;;
    supervise) supervise ;;
    boot)
      if ks_on; then fw_load; fi
      if [ "$(cat $D/wpx-boot 2>/dev/null)" = 1 ] && [ ! -f $D/wpx-stopped ]; then eng start; fi ;;
    start|stop|restart|active) eng "$1" ;;
  esac
fi
