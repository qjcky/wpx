// Подборщик правил «что → куда» — общий для вкладки «Правила» и выреза.
// Что: приложения в сети (по трафику; системные — в конце), сайты из текущих
// соединений (по домену), ИИ-инструменты терминала, готовые наборы. Ввод
// фильтрует; домен или программа, которых нет в списке, предлагаются как есть,
// несколько адресов разом — каждый отдельно. Куда: рабочий профиль, другие
// профили, постоянный IP, напрямую, блок.

import type { Conn, EngineInfo, Preset, ProfilesState, RouteRule, Tool, UserSet } from "../core/types";
import { ICON } from "../core/icons";

export type CandKind = "app" | "site" | "tool" | "preset";
export interface Cand { kind: CandKind; value: string; label: string; bytes: number; sys?: boolean; fresh?: boolean }
export interface Target { v: string; label: string; sub: string; cls: "main" | "prof" | "exit" | "direct" | "block" }

export const KIND_LABEL: Record<string, string> = { app: "приложение", site: "сайт", tool: "ИИ в терминале", preset: "набор", list: "список" };
export const KIND_ICON: Record<string, string> = { app: ICON.app, site: ICON.globe, tool: ICON.terminal, preset: ICON.layers, list: ICON.layers };

/** Имя программы для людей: «C:\\Games\\Aion2.exe» → «Aion2». */
export const appLabel = (v: string) => v.split(/[\\/]/).pop()!.replace(/\.exe$/i, "");

/** Системные процессы — в подсказках в конце (обычно правила им не нужны). */
const SYS_LINUX = /^(systemd.*|NetworkManager|avahi-daemon|chronyd|ntpd|packagekitd|snapd|fwupd|gvfsd.*|at-spi.*|dbus.*|apt|apt-get|http|https|cupsd|geoclue)$/;
const SYS = /^(svchost|system|lsass|services|wininit|smss|csrss|msmpeng|mpdefendercoreservice|searchhost|searchapp|searchindexer|backgroundtaskhost|runtimebroker|compattelrunner|nvcontainer|nvdisplay\.container|spoolsv|dashost|sihost|taskhostw|wudfhost|audiodg|msedgewebview2|smartscreen|wmiprvse)\.exe$/i;
const SELF = /^(wpx|wpx-lab|wpx-probe|wpx-trial|wpx-mihomo|mihomo)(\.exe)?$/i;

/** «www.youtube.com:443» → «youtube.com»; IP и одиночные имена — null. */
export function domainOf(host: string): string | null {
  const h = host.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/\.$/, "");
  if (!h || !h.includes(".") || /^[\d.]+$/.test(h) || h.includes(":") || /\s/.test(h)) return null;
  const p = h.split(".");
  const n = p.length >= 3 && /^(co|com|net|org|gov|edu|ac|or|ne|go|msk|spb)$/.test(p[p.length - 2]) ? 3 : 2;
  return p.slice(-n).join(".");
}

export function bytes(b: number) {
  if (b < 1024 ** 2) return `${Math.max(1, Math.round(b / 1024))} КБ`;
  if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(b < 10 * 1024 ** 2 ? 1 : 0)} МБ`;
  return `${(b / 1024 ** 3).toFixed(1)} ГБ`;
}

/** Наборы: готовые (без скрытых, `all` — со скрытыми) и свои. */
export function presetsOf(builtin: Preset[], net: { sets?: UserSet[]; hidden_presets?: string[] }, all = false): Preset[] {
  const hidden = new Set(net.hidden_presets ?? []);
  return [...builtin.filter(([id]) => all || !hidden.has(id)), ...(net.sets ?? []).map((u): Preset => [u.id, u.name, u.items, []])];
}

/** Строка своего набора: подсеть — как есть, ссылка или адрес — имя хоста
 *  без «www.»; не похоже ни на что — null. */
export function setItem(line: string): string | null {
  const raw = line.trim();
  if (/^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(raw)) return raw;
  const h = raw.toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/^[*+]?\./, "").replace(/^www\./, "").replace(/\.$/, "");
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h) ? h : null;
}

/** Имя процесса — номер версии: так в Linux выглядит Claude Code
 *  (`…/claude/versions/2.1.0`). Правила по такому имени бессмысленны. */
const versionName = (p: string) => /^v?\d+(\.\d+)+$/.test(p);

/** Все кандидаты: приложения, сайты, ИИ-инструменты, наборы — в таком порядке.
 *  Приложения и сайты, для которых уже есть правило, — тоже (даже если сейчас
 *  не в сети). */
export function candidates(conns: Conn[], presets: Preset[], rules: RouteRule[] = [], tools: Tool[] = []): Cand[] {
  const apps = new Map<string, number>(), sites = new Map<string, number>();
  for (const r of rules) {
    if (r.kind === "app" && ![...apps.keys()].some((k) => k.toLowerCase() === r.value.toLowerCase())) apps.set(r.value, 0);
    if (r.kind === "site") sites.set(r.value, 0);
  }
  for (const c of conns) {
    const v = c.up + c.down;
    if (c.process && c.process !== "—" && !SELF.test(c.process) && !versionName(c.process)) {
      const k = [...apps.keys()].find((x) => x.toLowerCase() === c.process.toLowerCase()) ?? c.process;
      apps.set(k, (apps.get(k) ?? 0) + v);
    }
    const d = domainOf(c.host || "");
    if (d) sites.set(d, (sites.get(d) ?? 0) + v);
  }
  const a = [...apps].map(([value, b]) => ({ kind: "app" as const, value, label: appLabel(value), bytes: b, sys: SYS.test(value) || SYS_LINUX.test(value) }))
    .sort((x, y) => Number(x.sys) - Number(y.sys) || y.bytes - x.bytes);
  const s = [...sites].map(([value, b]) => ({ kind: "site" as const, value, label: value, bytes: b })).sort((x, y) => y.bytes - x.bytes);
  // Установленные на этом ПК — первыми.
  const t = [...tools].sort((x, y) => Number(y.found) - Number(x.found)).map((x) => ({ kind: "tool" as const, value: x.id, label: x.title, bytes: 0, sys: !x.found }));
  const p = presets.map(([value, label]) => ({ kind: "preset" as const, value, label, bytes: 0 }));
  return [...a, ...s, ...t, ...p];
}

/** Вставили несколько адресов (через пробел, запятую, с новой строки) — вот они. */
function severalSites(q: string): string[] | null {
  const parts = q.split(/[\s,;]+/).filter(Boolean);
  if (parts.length < 2 || !parts.every((x) => /\./.test(x) && !/\.exe$/i.test(x))) return null;
  const hosts = parts.map(setItem).filter((x): x is string => !!x && !/^[\d./]+$/.test(x));
  return hosts.length === parts.length ? [...new Set(hosts)] : null;
}

/** Отбор по вводу; домен или программа, которых нет, — первой строкой «как есть».
 *  `linux` — у программ нет `.exe`. */
export function filter(all: Cand[], q: string, linux = false): Cand[] {
  const t = q.trim().toLowerCase();
  if (!t) return all;
  const many = severalSites(t);
  if (many) return many.map((v) => all.find((c) => c.kind === "site" && c.value === v) ?? { kind: "site", value: v, label: v, bytes: 0, fresh: true });
  const hit = all.filter((c) => c.label.toLowerCase().includes(t) || c.value.toLowerCase().includes(t));
  const extra: Cand[] = [];
  const isExe = /\.exe$/i.test(t) || /[\\/]/.test(t);
  const dom = isExe ? null : domainOf(t);
  if (isExe && !all.some((c) => c.kind === "app" && c.value.toLowerCase() === t.split(/[\\/]/).pop()))
    extra.push({ kind: "app", value: q.trim(), label: appLabel(q.trim()), bytes: 0, fresh: true });
  const zone = /^\.([a-z][a-z0-9-]{1,23})$/.exec(t)?.[1];
  if (zone) extra.push({ kind: "site", value: zone, label: `.${zone} — вся зона`, bytes: 0, fresh: true });
  else if (dom && !all.some((c) => c.kind === "site" && c.value === dom)) extra.push({ kind: "site", value: dom, label: dom, bytes: 0, fresh: true });
  // Просто слово без совпадений — может, это программа: «telegram» → telegram.exe.
  if (!hit.length && !extra.length && /^[\w-]+$/.test(t)) {
    extra.push({ kind: "app", value: linux ? q.trim() : `${t}.exe`, label: t, bytes: 0, fresh: true });
    extra.push({ kind: "site", value: `${t}.com`, label: `${t}.com`, bytes: 0, fresh: true });
  }
  return [...extra, ...hit];
}

/** Цели правила: рабочий, другие профили, постоянный IP, напрямую, блок. */
export function targets(profiles: ProfilesState | null, info: EngineInfo | null): Target[] {
  const ps = profiles?.profiles ?? [];
  const main = ps.find((p) => p.active);
  const kindOf = (p: (typeof ps)[number]) => (p.route.length ? "маршрут" : p.cascade ? "каскад" : p.endpoints.length ? "VPN" : "прокси");
  return [
    { v: "main", label: "Рабочий профиль", sub: main?.name ?? "—", cls: "main" as const },
    ...ps.filter((p) => !p.active).map((p) => ({ v: `profile:${p.id}`, label: p.name, sub: kindOf(p), cls: "prof" as const })),
    ...(info?.exits ?? []).map((x) => ({ v: `exit:${x.ip}`, label: `Постоянный IP`, sub: `${x.name} · ${x.ip} · ${x.ways.join(", ")}`, cls: "exit" as const })),
    { v: "direct", label: "Напрямую", sub: "мимо VPN", cls: "direct" as const },
    { v: "block", label: "Блокировать", sub: "без доступа", cls: "block" as const },
  ];
}

export const targetOf = (ts: Target[], v: string) => ts.find((t) => t.v === v);

/** Правило для кандидата, если уже есть (приложение — без учёта регистра). */
export function ruleFor(rules: RouteRule[], c: { kind: string; value: string }) {
  return rules.find((r) => r.kind === c.kind && (c.kind === "app" ? r.value.toLowerCase() === c.value.toLowerCase() : r.value === c.value));
}

/** Поставить правило наверх (прежнее для того же — убрать); target "" — только убрать.
 *  Новое правило для приложения — сразу «и всё, что она запускает», для
 *  сайта — «и что он подгружает»; у прежнего найденное и этот выбор сохраняются. */
export function upsert(rules: RouteRule[], kind: RouteRule["kind"], value: string, target: string): RouteRule[] {
  const same = (r: RouteRule) => r.kind === kind && (kind === "app" ? r.value.toLowerCase() === value.toLowerCase() : r.value === value);
  const old = rules.find(same);
  const rest = rules.filter((r) => !same(r));
  if (!target) return rest;
  const extra = kind === "app" || kind === "site" ? { follow: old?.follow ?? true, learned: old?.learned ?? [] } : {};
  return [{ kind, value, target, ...extra }, ...rest];
}

/** Сайт из готового набора (instagram.com) — правило на весь набор: сервисы
 *  грузят картинки и видео с других адресов (cdninstagram.com, fbcdn.net), и
 *  одно правило на сайт их не захватит. `note` — что сказать человеку. */
export function widen(presets: Preset[], kind: RouteRule["kind"], value: string): { kind: RouteRule["kind"]; value: string; note: string } {
  const host = value.toLowerCase().replace(/^www\./, "");
  // Зоны целиком (.ru) не расширяют: сайт из зоны — не весь набор.
  const p = kind === "site" ? presets.find(([, , ds]) => ds?.some((d) => d.includes(".") && (host === d || host.endsWith(`.${d}`)))) : undefined;
  if (!p) return { kind, value, note: "" };
  const other = (p[2] ?? []).filter((d) => d !== host).slice(0, 3).join(", ");
  return { kind: "preset", value: p[0], note: `«${value}» — часть набора «${p[1]}»: сервис грузит содержимое и с других адресов (${other}), поэтому правило на весь набор.` };
}

/** «app:codex.exe» → «codex.exe», «site:oaistatic.com» → «oaistatic.com». */
export const learnedLabel = (x: string) => x.replace(/^(maybe:|keep:)?(app|site):/, "");

/** Найденное у правила по видам: идут вместе с ним / чужие программы на выбор. */
export function learnedOf(r: RouteRule) {
  const all = r.learned ?? [];
  return {
    apps: all.filter((x) => /^(keep:)?app:/.test(x)),
    sites: all.filter((x) => x.startsWith("site:")),
    maybe: all.filter((x) => x.startsWith("maybe:")),
  };
}

const under = (host: string, d: string) => host === d || host.endsWith(`.${d}`);

/** Первое правило, под которое попадёт программа или сайт (−1 — ни одно).
 *  Внутрь больших списков не смотрим: их состав окно не знает. */
export function coveredBy(rules: RouteRule[], c: { kind: string; value: string }, presets: Preset[], tools: Tool[]): number {
  const v = c.value.toLowerCase();
  const domains = (r: RouteRule): string[] =>
    r.kind === "site" ? [r.value.toLowerCase(), ...(r.follow ? learnedOf(r).sites.map(learnedLabel) : [])]
    : r.kind === "preset" ? presets.find(([id]) => id === r.value)?.[2] ?? []
    : r.kind === "tool" ? tools.find((t) => t.id === r.value)?.domains ?? []
    : r.kind === "app" && r.follow ? learnedOf(r).sites.map(learnedLabel) : [];
  return rules.findIndex((r) => {
    if (c.kind === "site") return domains(r).some((d) => under(v, d));
    if (c.kind !== "app") return r.kind === c.kind && r.value === c.value;
    if (r.kind === "tool") return !!tools.find((t) => t.id === r.value)?.names.includes(appLabel(v));
    return r.kind === "app" && (r.value.toLowerCase() === v || (!!r.follow && learnedOf(r).apps.some((x) => learnedLabel(x).toLowerCase() === v)));
  });
}
