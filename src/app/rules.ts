// Вкладка «Правила»: какой программе или сайту каким путём ходить.
// Сверху — «что добавить» (rulepick.ts): вид, плитки, поиск → плитки «куда».
// Ниже — что куда идёт: по путям (видно, что ходит через каждый профиль) или
// по порядку (первое совпавшее решает). Подробности правила — помощники
// программы, адреса сайта — раскрываются. Правки копятся в полосе снизу:
// проверяются сами и вступают в силу по «Применить» (перезапуск с откатом).

import type { Api } from "../core/api";
import type { Conn, NetSettings, ProfilesState, RouteRule } from "../core/types";
import { $, esc, modal, runEngineOp, STEPS_RESTART } from "../core/ui";
import { ICON } from "../core/icons";
import { appLabel, bytes, candidates, coveredBy, filter, KIND_ICON, KIND_LABEL, learnedLabel, learnedOf, presetsOf, ruleFor, targetOf, targets, upsert, widen, type Cand, type CandKind, type Target } from "./rulepick";
import { inside, manageSets, type SetsState } from "./rulesets";

let api: Api;
/** Правила и наборы с несохранёнными правками. */
const st: SetsState = { info: null, rules: [], sets: [], hidden: [] };
let profiles: ProfilesState = { profiles: [], active: null };
let mode: NetSettings["mode"] = "strict";
let dirty = false;
let conns: Conn[] = [];

const keyOf = (r: { kind: string; value: string }) => `${r.kind}:${r.value.toLowerCase()}`;

/** Что показано: по путям или по порядку; раскрытые правила; выбор нескольких. */
const VIEW = "wpx.rules.view";
let view: "path" | "order" = localStorage.getItem(VIEW) === "order" ? "order" : "path";
const open = new Set<string>();
let choosing = false;
const chosen = new Set<string>();
let flash = new Set<string>();

/** Подборщик: вид плиток и отмеченное — пустить одним путём. */
let tab: CandKind = "app";
const picked = new Map<string, Cand>();
let showAll = false;

async function load() {
  try {
    [st.info, profiles] = await Promise.all([api.engineInfo(), api.profiles()]);
  } catch { return; }
  const net = st.info.net;
  st.rules = net.rules.map((r) => ({ ...r }));
  st.sets = (net.sets ?? []).map((u) => ({ ...u, items: [...u.items] }));
  st.hidden = [...(net.hidden_presets ?? [])];
  mode = net.mode;
  dirty = false;
  choosing = false;
  chosen.clear();
  render();
  try { conns = (await api.conns()).conns; } catch { conns = []; }
  renderPick();
}

const linux = () => st.info?.os === "linux";
const tools = () => st.info?.tools ?? [];
/** Наборы для подборщика (без скрытых) или все — для названий и состава. */
const presets = (all = false) => presetsOf(st.info?.presets ?? [], { sets: st.sets, hidden_presets: st.hidden }, all);
const paths = () => targets(profiles, st.info);
const targetName = (x: Target) =>
  x.cls === "main" ? `Рабочий «${x.sub}»` : x.cls === "exit" ? `Постоянный IP ${x.sub}` : x.cls === "prof" ? `${x.label} (${x.sub})` : x.label;

/** Название правила для людей. */
function what(r: { kind: string; value: string }) {
  if (r.kind === "preset") return presets(true).find(([id]) => id === r.value)?.[1] ?? r.value;
  if (r.kind === "list") return st.info?.lists.find(([id]) => id === r.value)?.[1] ?? r.value;
  if (r.kind === "tool") return tools().find((t) => t.id === r.value)?.title ?? r.value;
  if (r.kind === "app") return appLabel(r.value);
  return r.value.includes(".") ? r.value : `.${r.value === "xn--p1ai" ? "рф" : r.value} — вся зона`;
}

/** Правило в туннель дополняется найденным на лету: «найденное» движок берёт
 *  по 127.0.0.1, поэтому «напрямую» и «блок» — без него. */
const canFollow = (r: RouteRule) => (r.kind === "app" || r.kind === "site") && r.target !== "direct" && r.target !== "block";

// ─── Что куда идёт ───

/** Подпись под названием: вид и коротко — что ещё идёт вместе с ним. */
function subtitle(r: RouteRule) {
  const bits = [KIND_LABEL[r.kind] ?? r.kind];
  if (r.kind === "preset") {
    const [, , domains, lists] = presets(true).find(([id]) => id === r.value) ?? [];
    if (domains?.length) bits.push(`адресов: ${domains.length}`);
    if (lists?.length) bits.push("с готовыми списками");
  }
  if (r.kind === "tool") bits.push("программа и сайты сервиса");
  if (canFollow(r) && r.follow) {
    const f = learnedOf(r);
    if (f.apps.length) bits.push(`с помощниками: ${f.apps.length}`);
    if (f.sites.length) bits.push(`с адресами: ${f.sites.length}`);
    if (f.maybe.length) bits.push(`на выбор: ${f.maybe.length}`);
  }
  return bits.join(" · ");
}

/** Правило, которое до дела не дойдёт: раньше срабатывает другое. */
function shadow(i: number): { by: RouteRule; same: boolean } | null {
  const r = st.rules[i];
  if (r.kind !== "app" && r.kind !== "site") return null;
  const j = coveredBy(st.rules.slice(0, i), r, presets(true), tools());
  return j < 0 ? null : { by: st.rules[j], same: st.rules[j].target === r.target };
}

function chips(list: string[], i: number, kind: "app" | "site" | "maybe") {
  return list.map((x) => {
    const act = kind === "maybe" ? `<button type="button" data-keep="${esc(x)}" data-i="${i}" title="Вести тем же путём" aria-label="Вести тем же путём">+</button>` : "";
    return `<span class="rr-found ${kind}">${esc(learnedLabel(x))}${act}<button type="button" data-forget="${esc(x)}" data-i="${i}" title="Убрать и больше не находить" aria-label="Убрать">✕</button></span>`;
  }).join("");
}

/** Раскрытое правило: помощники программы или адреса сайта, состав набора. */
function details(r: RouteRule, i: number) {
  const s = shadow(i);
  const warn = s ? `<p class="rr-note ${s.same ? "" : "warn"}"><span>${s.same
    ? `То же самое уже делает правило «${esc(what(s.by))}» — это можно убрать.`
    : `Раньше срабатывает правило «${esc(what(s.by))}». Чтобы работало это, поднимите его выше.`}</span>
    ${s.same ? "" : `<button type="button" class="btn sm" data-ru="raise" data-i="${i}">Поднять выше</button>`}</p>` : "";
  if (!canFollow(r)) {
    if (r.kind === "app") return `${warn}<p class="rr-note">Только сама программа. Её помощников wpx ведёт следом, когда правило ведёт в профиль.</p>`;
    if (r.kind === "site") return `${warn}<p class="rr-note">Сайт и все его поддомены.</p>`;
    return `<p class="rr-note"><span>${r.kind === "tool" ? "Ведёт программу в терминале и сайты сервиса — вход и работа идут с одного адреса." : "Одно правило сразу на все адреса набора."}</span>
      <button type="button" class="btn sm" data-inside="${r.kind}:${esc(r.value)}">Что внутри</button></p>`;
  }
  const f = learnedOf(r);
  const site = r.kind === "site";
  const [label, hint] = site
    ? ["И то, что сайт подгружает", "wpx сам находит адреса, с которых сайт берёт картинки и видео и которые напрямую не открываются (как cdninstagram.com у Instagram)."]
    : ["И её помощников", "wpx сам находит процессы той же программы (как Codex у ChatGPT) и адреса, на которые они ходят."];
  const block = (title: string, body: string) => (body ? `<div class="rr-block"><small>${title}</small><div>${body}</div></div>` : "");
  return `${warn}<label class="rr-toggle"><input type="checkbox" data-follow="${i}" ${r.follow ? "checked" : ""}><span><b>${label}</b><small>${hint}</small></span></label>`
    + (r.follow ? block("Идут тем же путём", chips(f.apps, i, "app") + chips(f.sites, i, "site"))
      + block("Запускала, но это другие программы — не ведём. Нужна какая-то — нажмите «+»", chips(f.maybe, i, "maybe"))
      + (f.apps.length + f.sites.length + f.maybe.length ? "" : `<p class="rr-note">Пока ничего не нашлось — появится, когда ${site ? "вы откроете сайт" : "программа поработает"}.</p>`) : "");
}

/** Выбор пути в строке — <select> в цветной метке. */
function targetSelect(attr: string, cur: string, list = paths()) {
  const t = targetOf(list, cur);
  return `<label class="rr-to ${t?.cls ?? "gone"}"><select ${attr} aria-label="Куда пускать">${t ? "" : `<option value="${esc(cur)}" selected>профиль удалён — выберите путь</option>`}${list.map((x) =>
    `<option value="${esc(x.v)}" ${x.v === cur ? "selected" : ""}>${esc(targetName(x))}</option>`).join("")}</select></label>`;
}

function row(r: RouteRule, i: number) {
  const k = keyOf(r), on = open.has(k), s = shadow(i);
  const mark = s ? `<span class="rr-tag ${s.same ? "" : "warn"}" title="${esc(s.same ? `Уже есть в правиле «${what(s.by)}»` : `Раньше срабатывает «${what(s.by)}»`)}">${s.same ? "повтор" : "не сработает"}</span>` : "";
  const lead = choosing ? `<input type="checkbox" class="rr-pick" data-pick="${i}" ${chosen.has(k) ? "checked" : ""} aria-label="Отметить правило">`
    : view === "order" ? `<span class="rr-n">${i + 1}</span>` : "";
  const move = view === "order" ? `<button type="button" data-ru="up" data-i="${i}" ${i === 0 ? "disabled" : ""} title="Выше — проверяется раньше" aria-label="Выше">↑</button>
      <button type="button" data-ru="down" data-i="${i}" ${i === st.rules.length - 1 ? "disabled" : ""} title="Ниже" aria-label="Ниже">↓</button>` : "";
  return `<li class="rr${lead ? " lead" : ""}${flash.has(k) ? " new" : ""}${chosen.has(k) ? " chosen" : ""}${on ? " open" : ""}">${lead}
    <button type="button" class="rr-main" data-open="${i}" aria-expanded="${on}" title="${esc(r.kind === "app" || r.kind === "site" ? r.value : what(r))}">
      <span class="rr-ico ${r.kind}">${KIND_ICON[r.kind] ?? ICON.layers}</span>
      <span class="rr-what"><b>${esc(what(r))}</b><small>${esc(subtitle(r))}</small></span>${mark}<i class="rr-chev" aria-hidden="true"></i></button>
    ${targetSelect(`data-i="${i}"`, r.target)}
    <span class="rr-acts">${move}<button type="button" class="del" data-ru="del" data-i="${i}" title="Убрать правило" aria-label="Убрать правило">✕</button></span>
    ${on ? `<div class="rr-more">${details(r, i)}</div>` : ""}</li>`;
}

function render() {
  const q = $<HTMLInputElement>("ruFind").value.trim().toLowerCase();
  const n = st.rules.length;
  $("ruCount").textContent = n ? String(n) : "";
  $("ruTools").hidden = n < 2;
  $("ruFindBox").hidden = n < 8;
  document.querySelectorAll<HTMLButtonElement>("#ruView button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.v === view)));
  $("ruChoose").textContent = choosing ? "готово" : "выбрать несколько";
  const hit = (r: RouteRule) => !q || what(r).toLowerCase().includes(q) || r.value.toLowerCase().includes(q)
    || (r.learned ?? []).some((x) => !x.startsWith("skip:") && x.toLowerCase().includes(q));
  const rows = st.rules.map((r, i) => ({ r, i })).filter(({ r }) => hit(r));
  const list = (items: typeof rows) => `<ol class="ru-list">${items.map(({ r, i }) => row(r, i)).join("")}</ol>`;
  let html: string;
  if (!n) html = `<p class="ru-empty">Правил пока нет — всё идёт одним путём, как выбрано ниже. Отметьте программу или сайт выше, чтобы пустить их иначе.</p>`;
  else if (!rows.length) html = `<p class="ru-empty">Ничего не нашлось.</p>`;
  else if (view === "order") html = list(rows);
  else {
    const ts = paths();
    const groups: { t?: Target; items: typeof rows }[] = ts.map((t) => ({ t, items: rows.filter(({ r }) => r.target === t.v) }));
    groups.push({ items: rows.filter(({ r }) => !targetOf(ts, r.target)) });
    html = groups.filter((g) => g.items.length).map(({ t, items }) =>
      `<section class="ru-grp ${t?.cls ?? "gone"}"><h3><i></i>${esc(t ? targetName(t) : "Профиль удалён")}<small>${items.length}</small></h3>${list(items)}</section>`).join("");
  }
  $("ruList").innerHTML = html;
  $("ruOrderNote").hidden = view !== "order" || n < 2;
  renderRest();
  renderBulk();
  renderBar();
}

/** Последняя строка — «всё остальное»: рабочий профиль или напрямую. */
function renderRest() {
  const list = paths().filter((t) => t.v === "main" || t.v === "direct");
  $("ruRest").innerHTML = `<span class="rr-main"><span class="rr-ico">${ICON.pc}</span><span class="rr-what"><b>Всё остальное</b><small>что не попало ни в одно правило</small></span></span>`
    + targetSelect("", mode === "strict" ? "main" : "direct", list);
  const toProfile = st.rules.some((r) => r.target !== "direct" && r.target !== "block");
  $("ruDefaultNote").textContent = mode === "strict"
    ? "Весь остальной трафик ПК идёт через рабочий профиль. Упал профиль — интернета нет: ничего не уходит мимо."
    : !toProfile
    ? "Пока ни одно правило не ведёт в профиль — весь трафик идёт напрямую. Добавляйте сайты и приложения, когда понадобится."
    : "Всё, что не попало в правила, идёт напрямую. Если на роутере kill switch, он прямой трафик не выпустит — тогда выберите рабочий профиль.";
}

// ─── Несколько правил сразу ───

/** Отмеченные правила-сайты. */
const chosenSites = () => st.rules.filter((r) => r.kind === "site" && chosen.has(keyOf(r)));

function renderBulk() {
  for (const k of [...chosen]) if (!st.rules.some((r) => keyOf(r) === k)) chosen.delete(k);
  const box = $("ruBulk");
  box.hidden = !choosing;
  if (!choosing) return;
  const n = chosen.size;
  box.innerHTML = `<label class="ru-all"><input type="checkbox" id="ruAll" ${n === st.rules.length ? "checked" : ""}> все</label>` + (n
    ? `<span>выбрано ${n} →</span><label class="rr-to prof"><select id="ruBulkTo"><option value="" selected disabled>через что пускать…</option>${paths().map((x) => `<option value="${esc(x.v)}">${esc(targetName(x))}</option>`).join("")}</select></label>`
      + (chosenSites().length >= 2 ? `<button type="button" class="btn sm" id="ruToSet" title="Отмеченные сайты и то, что они подгружают, станут одним правилом набора">в свой набор…</button>` : "")
      + `<button type="button" class="btn sm danger" id="ruBulkDel">убрать</button>`
    : `<span class="hint">отметьте правила, чтобы сменить им путь или убрать разом</span>`);
}

/** Отмеченные сайты — в свой набор: вместо россыпи правил одно правило набора с тем же путём. */
async function toSet() {
  const list = chosenSites();
  const items = [...new Set(list.flatMap((r) => [r.value, ...learnedOf(r).sites.map(learnedLabel)]))];
  const target = list[0].target;
  const route = targetOf(paths(), target);
  const same = list.every((r) => r.target === target);
  if (!(await modal("Свой набор из отмеченных сайтов", `
    <p>Отмеченные сайты (${list.length}) и то, что они подгружают, станут одним правилом набора — всего адресов: ${items.length}. Путь — ${esc(route ? targetName(route) : target)}${same ? "" : ", как у первого отмеченного"}.</p>
    <label class="field"><span>Куда</span><select id="tsTo"><option value="">новый набор</option>${st.sets.map((u) => `<option value="${esc(u.id)}">в «${esc(u.name)}»</option>`).join("")}</select></label>
    <label class="field"><span>Название нового набора</span><input id="tsName" value="Мои сайты" maxlength="60"></label>`, "Объединить", "Отмена"))) return;
  const name = $<HTMLInputElement>("tsName").value.trim() || "Мои сайты";
  // Набор с таким названием уже есть — дописываем в него.
  const id = $<HTMLSelectElement>("tsTo").value || st.sets.find((u) => u.name === name)?.id || `u${Date.now().toString(36)}`;
  st.sets = st.sets.some((u) => u.id === id)
    ? st.sets.map((u) => (u.id === id ? { ...u, items: [...new Set([...u.items, ...items])] } : u))
    : [...st.sets, { id, name, items }];
  const at = st.rules.indexOf(list[0]);
  st.rules = st.rules.filter((r) => !list.includes(r));
  if (!st.rules.some((r) => r.kind === "preset" && r.value === id)) st.rules.splice(at, 0, { kind: "preset", value: id, target });
  chosen.clear();
  choosing = false;
  change();
}

// ─── Подборщик: что → куда ───

const TABS: [CandKind, string][] = [["app", "Программы"], ["site", "Сайты"], ["tool", "ИИ в терминале"], ["preset", "Готовые наборы"]];

function chip(c: Cand) {
  const at = coveredBy(st.rules, c, presets(true), tools());
  const r = at >= 0 ? st.rules[at] : undefined;
  const t = r && targetOf(paths(), r.target);
  const meta = t ? `→ ${t.cls === "main" ? "рабочий" : t.label}`
    : c.fresh ? (c.kind === "app" ? "новое приложение" : "новый сайт")
    : c.kind === "tool" ? (c.sys ? "не найден на этом ПК" : "установлен")
    : c.bytes ? bytes(c.bytes) : "";
  const title = r && t ? `${c.value} — ${keyOf(r) === keyOf(c) ? "уже идёт" : `уже идёт по правилу «${what(r)}»`}: ${targetName(t)}` : c.value;
  return `<button type="button" class="rp-chip ${c.kind}${c.sys ? " sys" : ""}${t ? " has" : ""}" data-k="${c.kind}" data-v="${esc(c.value)}" aria-pressed="${picked.has(keyOf(c))}" title="${esc(title)}">
    ${KIND_ICON[c.kind]}<span>${esc(c.label)}</span>${meta ? `<small>${esc(meta)}</small>` : ""}</button>`;
}

const allCands = () => candidates(conns, presets(), st.rules, tools());

function renderPick() {
  const q = $<HTMLInputElement>("ruQuery").value.trim();
  const all = allCands();
  $("ruTabs").hidden = !!q;
  $("ruTabs").innerHTML = TABS.map(([k, label]) => `<button type="button" role="tab" data-v="${k}" aria-selected="${tab === k}">${label}</button>`).join("");
  let list: Cand[], more = "";
  if (q) list = filter(all, q, linux()).slice(0, 24);
  else {
    // Без правила — первыми: добавлять чаще нужно их.
    const has = (c: Cand) => Number(!!ruleFor(st.rules, c));
    const mine = all.filter((c) => c.kind === tab).sort((a, b) => has(a) - has(b));
    list = showAll ? mine : mine.filter((c) => !c.sys || c.kind === "tool").slice(0, 14);
    if (mine.length > list.length) more = `<button type="button" class="rp-more" id="ruMore">ещё ${mine.length - list.length}</button>`;
    if (tab === "preset") more += `<button type="button" class="rp-more" id="ruSets">+ свой набор · скрыть готовые</button>`;
  }
  // Отмеченное не пропадает из виду, даже если ищут уже другое.
  const kept = [...picked.values()].filter((c) => !list.some((x) => keyOf(x) === keyOf(c)));
  const empty = q ? "Ничего не нашлось. Введите имя программы (telegram) или адрес сайта (chatgpt.com)."
    : tab === "app" ? "Программы появятся, когда выйдут в сеть. Нужной нет — введите её имя в поиске."
    : "Сайты появятся, когда вы их откроете. Нужного нет — введите его адрес в поиске.";
  $("ruPickWhat").innerHTML = [...kept, ...list].map(chip).join("") + more || `<p class="rp-empty">${empty}</p>`;
  renderTargets();
}

function renderTargets() {
  const list = [...picked.values()];
  $("ruPickTo").hidden = !list.length;
  if (!list.length) return;
  const rule = list.length === 1 ? ruleFor(st.rules, list[0]) : undefined;
  const names = list.slice(0, 3).map((c) => c.label).join(", ") + (list.length > 3 ? ` и ещё ${list.length - 3}` : "");
  $("ruPickName").innerHTML = `<b>${esc(names)}</b><span class="rp-q">— куда пустить?</span>`;
  $("ruTargets").innerHTML = paths().map((t) => `<button type="button" class="rp-t ${t.cls}${t.v === rule?.target ? " cur" : ""}" data-t="${esc(t.v)}">
      <b>${esc(t.label)}</b><small>${esc(t.sub)}</small></button>`).join("")
    + (rule ? `<button type="button" class="rp-t none" data-t=""><b>Убрать правило</b><small>как всё остальное</small></button>` : "");
}

/** Отметить или снять отметку. */
function toggle(c: Cand) {
  const k = keyOf(c);
  if (!picked.delete(k)) picked.set(k, c);
  renderPick();
}

function choose(target: string) {
  const notes: string[] = [];
  flash = new Set();
  // С конца: отмеченное первым окажется выше.
  for (const c of [...picked.values()].reverse()) {
    // Убирают правило — то, что выбрали; добавляют сайт из набора — весь набор.
    const w = target ? widen(presets(), c.kind, c.value) : { kind: c.kind, value: c.value, note: "" };
    st.rules = upsert(st.rules, w.kind, w.value, target);
    if (target) flash.add(keyOf(w));
    if (w.note) notes.push(w.note);
  }
  picked.clear();
  $<HTMLInputElement>("ruQuery").value = "";
  change();
  $("ruNote").textContent = notes[0] ?? "";
  $("ruNote").hidden = !notes.length;
  renderPick();
  document.querySelector("#ruList .rr.new")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  window.setTimeout(() => { flash = new Set(); document.querySelectorAll("#ruList .rr.new").forEach((e) => e.classList.remove("new")); }, 1600);
}

// ─── Полоса «не применено» ───

let checkTimer = 0;
let checkState: { cls: "" | "ok" | "bad"; text: string } = { cls: "", text: "" };

function change() {
  dirty = true;
  $("ruNote").hidden = true;
  checkState = { cls: "", text: "проверяю…" };
  window.clearTimeout(checkTimer);
  checkTimer = window.setTimeout(() => void check(), 700);
  render();
}

function renderBar() {
  $("ruBar").hidden = !dirty;
  const s = $("ruState");
  s.textContent = checkState.text;
  s.title = checkState.text;
  s.className = `ru-state ${checkState.cls}`;
  $<HTMLButtonElement>("ruApply").disabled = checkState.cls === "bad";
  $<HTMLButtonElement>("ruSave").disabled = checkState.cls === "bad";
}

/** «maybe:app:x.exe» → «app:x.exe»: одна программа — одно решение. */
const bare = (x: string) => x.replace(/^(maybe|keep|skip):/, "");

function netOf(fresh: NetSettings): NetSettings {
  // Найденное на лету (follow.rs) — не затирать, пока вкладка была открыта.
  const rules = st.rules.map((r) => {
    if (r.kind !== "app" && r.kind !== "site") return r;
    const mine = r.learned ?? [];
    const found = fresh.rules.find((x) => keyOf(x) === keyOf(r))?.learned ?? [];
    return { ...r, learned: [...mine, ...found.filter((x) => !mine.some((y) => bare(y) === bare(x)))] };
  });
  return { ...fresh, mode, sets: st.sets, hidden_presets: st.hidden, rules };
}

/** Конфиг с правками проверяется сам (`mihomo -t`, систему не меняет). */
async function check() {
  try {
    await api.netCheck(netOf((await api.engineInfo()).net));
    checkState = { cls: "ok", text: "✓ правила в порядке" };
  } catch (e) {
    checkState = { cls: "bad", text: String(e) };
  }
  renderBar();
}

async function save(apply: boolean) {
  // Свежие настройки движка — правила не затирают то, что поменяли на «Движке».
  const store = async () => {
    await api.netSave(netOf((await api.engineInfo()).net));
    dirty = false;
    render();
  };
  if (!apply) {
    try { await store(); }
    catch (e) { checkState = { cls: "bad", text: String(e) }; renderBar(); return; }
    await modal("Правила сохранены", `<div class="result ok">Движок возьмёт их при следующем перезапуске. Применить сразу — кнопка «Применить».</div>`, "Понятно", null);
    return;
  }
  // Сохраняем только после подтверждения: отказ ничего не меняет.
  await runEngineOp({
    title: "Применить правила",
    intro: "<p>Движок перезапустится с новыми правилами. Если туннель не поднимется — всё вернётся как было.</p>",
    confirm: "Применить",
    steps: STEPS_RESTART,
    call: async () => { await store(); return api.engineApplyNet(); },
  });
}

// ─── События ───

/** Найденное: вести или убрать — сразу и в движке, без «Применить». */
function settle(i: number, item: string, keep: boolean) {
  const r = st.rules[i];
  const b = bare(item);
  r.learned = [...(r.learned ?? []).filter((x) => bare(x) !== b), !keep ? `skip:${b}` : b.startsWith("app:") ? `keep:${b}` : b];
  render();
  void api.followSet(r.kind, r.value, b, keep).catch(() => { /* правило ещё не сохранено — уйдёт с «Применить» */ });
}

function onList(e: Event) {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("button");
  if (!b) return;
  const d = b.dataset, i = Number(d.i);
  if (d.inside) {
    const [kind, ...id] = d.inside.split(":");
    void inside(api, st, kind, id.join(":"));
  } else if (d.open !== undefined) {
    const k = keyOf(st.rules[Number(d.open)]);
    const set = choosing ? chosen : open;
    if (!set.delete(k)) set.add(k);
    render();
  } else if (d.forget) settle(i, d.forget, false);
  else if (d.keep) settle(i, d.keep, true);
  else if (d.ru) {
    const [r] = st.rules.splice(i, 1);
    if (d.ru === "up") st.rules.splice(i - 1, 0, r);
    if (d.ru === "down") st.rules.splice(i + 1, 0, r);
    // «Поднять выше» — сразу над правилом, которое его перекрывало.
    if (d.ru === "raise") st.rules.splice(Math.max(0, coveredBy(st.rules.slice(0, i), r, presets(true), tools())), 0, r);
    change();
    renderPick();
  }
}

function onListChange(e: Event) {
  const el = e.target;
  if (el instanceof HTMLSelectElement && el.dataset.i) { st.rules[Number(el.dataset.i)].target = el.value; change(); renderPick(); }
  if (!(el instanceof HTMLInputElement)) return;
  if (el.dataset.follow) { st.rules[Number(el.dataset.follow)].follow = el.checked; change(); }
  if (el.dataset.pick) {
    const k = keyOf(st.rules[Number(el.dataset.pick)]);
    if (el.checked) chosen.add(k); else chosen.delete(k);
    render();
  }
}

function initPicker() {
  const q = $<HTMLInputElement>("ruQuery");
  q.addEventListener("input", () => renderPick());
  // Список адресов столбиком: поле ввода склеило бы строки.
  q.addEventListener("paste", (e) => {
    const text = e.clipboardData?.getData("text") ?? "";
    if (!/[\r\n]/.test(text.trim())) return;
    e.preventDefault();
    q.setRangeText(text.trim().replace(/\s+/g, " "), q.selectionStart ?? 0, q.selectionEnd ?? q.value.length, "end");
    renderPick();
  });
  q.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { q.value = ""; picked.clear(); renderPick(); }
    if (e.key !== "Enter" || !q.value.trim()) return;
    // Enter: вставили несколько адресов — берём все, иначе — первую подсказку.
    const list = filter(allCands(), q.value, linux());
    const many = /[\s,;]/.test(q.value.trim()) && list.length > 1 && list.every((c) => c.kind === "site");
    (many ? list : list.slice(0, 1)).forEach((c) => picked.set(keyOf(c), c));
    q.value = "";
    renderPick();
    $("ruTargets").querySelector<HTMLButtonElement>(".rp-t")?.focus();
  });
  $("ruTabs").addEventListener("click", (e) => {
    const v = (e.target as HTMLElement).closest<HTMLButtonElement>("button")?.dataset.v as CandKind | undefined;
    if (v) { tab = v; showAll = false; renderPick(); }
  });
  $("ruPickWhat").addEventListener("click", (e) => {
    const el = e.target as HTMLElement;
    if (el.closest("#ruMore")) { showAll = true; renderPick(); return; }
    if (el.closest("#ruSets")) { void manageSets(st, change).then(renderPick); return; }
    const b = el.closest<HTMLButtonElement>(".rp-chip");
    if (!b) return;
    const k = `${b.dataset.k}:${b.dataset.v!.toLowerCase()}`;
    const c = picked.get(k) ?? filter(allCands(), q.value, linux()).find((x) => keyOf(x) === k);
    if (c) toggle(c);
  });
  $("ruPickBack").addEventListener("click", () => { picked.clear(); renderPick(); });
  $("ruTargets").addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>(".rp-t");
    if (b) choose(b.dataset.t ?? "");
  });
  $("ruTargets").addEventListener("keydown", (e) => { if (e.key === "Escape") { picked.clear(); renderPick(); } });
}

function initBulk() {
  $("ruChoose").addEventListener("click", () => { choosing = !choosing; chosen.clear(); render(); });
  $("ruBulk").addEventListener("change", (e) => {
    const el = e.target;
    if (el instanceof HTMLInputElement && el.id === "ruAll") {
      chosen.clear();
      if (el.checked) st.rules.forEach((r) => chosen.add(keyOf(r)));
      render();
    }
    if (el instanceof HTMLSelectElement && el.id === "ruBulkTo") {
      st.rules.forEach((r) => { if (chosen.has(keyOf(r))) r.target = el.value; });
      choosing = false;
      change();
      renderPick();
    }
  });
  $("ruBulk").addEventListener("click", (e) => {
    const id = (e.target as HTMLElement).id;
    if (id === "ruToSet") void toSet();
    if (id === "ruBulkDel") { st.rules = st.rules.filter((r) => !chosen.has(keyOf(r))); choosing = false; change(); renderPick(); }
  });
}

export function initRules(a: Api) {
  api = a;
  initPicker();
  initBulk();
  $("ruFind").addEventListener("input", render);
  $("ruView").addEventListener("click", (e) => {
    const v = (e.target as HTMLElement).closest<HTMLButtonElement>("button")?.dataset.v;
    if (!v) return;
    view = v === "order" ? "order" : "path";
    localStorage.setItem(VIEW, view);
    render();
  });
  $("ruList").addEventListener("click", onList);
  $("ruList").addEventListener("change", onListChange);
  $("ruRest").addEventListener("change", (e) => { mode = (e.target as HTMLSelectElement).value === "main" ? "strict" : "apps"; change(); });
  $("ruUndo").addEventListener("click", () => void load());
  $("ruSave").addEventListener("click", () => void save(false));
  $("ruApply").addEventListener("click", () => void save(true));
  // Нашлось на лету (follow.rs) — сразу в строке правила.
  if ("__TAURI_INTERNALS__" in window) {
    void import("@tauri-apps/api/event").then(({ listen }) => listen<{ kind: string; app: string; item: string }>("follow-learned", ({ payload: p }) => {
      const r = st.rules.find((x) => keyOf(x) === `${p.kind}:${p.app.toLowerCase()}`);
      if (!r || (r.learned ?? []).some((x) => x === p.item || (/^(keep|skip):/.test(x) && bare(x) === bare(p.item)))) return;
      r.learned = [...(r.learned ?? []).filter((x) => bare(x) !== bare(p.item)), p.item];
      render();
    }));
  }
  // Из «Трафика»: «→ правило» у приложения или сайта — сразу к выбору «куда».
  window.addEventListener("wpx:rule", (e) => {
    const d = (e as CustomEvent<{ kind: "app" | "site"; value: string }>).detail;
    document.querySelector<HTMLButtonElement>('[data-page="rules"]')?.click();
    const go = () => { picked.clear(); toggle({ kind: d.kind, value: d.value, label: d.kind === "app" ? appLabel(d.value) : d.value, bytes: 0 }); };
    // Несохранённые правки не затираем — сразу к выбору «куда».
    if (dirty) go();
    else void load().then(go);
  });
}

export function onRulesShown() {
  if (!dirty) void load();
}
