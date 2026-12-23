// Наборы для правил: окно «Что внутри» (адреса набора и состав его списков) и
// окно «Наборы» — свои добавить, изменить, удалить; готовые скрыть или вернуть.

import type { Api } from "../core/api";
import type { EngineInfo, Preset, RouteRule, UserSet } from "../core/types";
import { $, esc, modal } from "../core/ui";
import { presetsOf, setItem } from "./rulepick";

/** То, что правит окно «Наборы»: живёт на вкладке «Правила». */
export interface SetsState { info: EngineInfo | null; rules: RouteRule[]; sets: UserSet[]; hidden: string[] }

const domainRow = (d: string) => (d.includes(".") ? d : `.${d === "xn--p1ai" ? "рф" : d} — вся зона`);

/** Адреса набора и состав его списков (списки — с поиском: их сотни). */
export async function inside(api: Api, st: SetsState, kind: string, id: string) {
  const presets: Preset[] = presetsOf(st.info?.presets ?? [], { sets: st.sets, hidden_presets: st.hidden }, true);
  const preset = kind === "preset" ? presets.find(([p]) => p === id) : undefined;
  const tool = kind === "tool" ? st.info?.tools.find((t) => t.id === id) : undefined;
  const listTitle = (l: string) => st.info?.lists.find(([x]) => x === l)?.[1] ?? l;
  const lists = kind === "list" ? [id] : preset?.[3] ?? [];
  const domains = tool?.domains ?? preset?.[2] ?? [];
  const title = tool?.title ?? (kind === "list" ? listTitle(id) : preset?.[1] ?? id);
  const body = (tool ? `<p>Правило ведёт саму программу в терминале — всё, что она открывает, — и сайты сервиса. Поэтому вход в аккаунт в браузере и работа в терминале идут с одного адреса.</p>` : "")
    + (domains.length ? `<div class="in-sec"><h3>Адреса — с поддоменами</h3><ol class="in-list">${domains.map((d) => `<li>${esc(domainRow(d))}</li>`).join("")}</ol></div>` : "")
    + lists.map((l) => `<div class="in-sec" data-list="${esc(l)}"><h3>${esc(listTitle(l))}</h3><p class="hint">загружаю…</p></div>`).join("");
  const done = modal(`Что внутри «${title}»`, body || "<p>Набор пуст.</p>", null, "Закрыть");
  const FROM = { builtin: "встроен в wpx — только собственные сети сервиса", engine: "копия движка — он обновляет список раз в сутки", cache: "скачан за последние сутки", fresh: "скачан сейчас" };
  await Promise.all(lists.map(async (l) => {
    const box = document.querySelector<HTMLElement>(`#modalBody [data-list="${CSS.escape(l)}"]`);
    if (!box) return;
    try {
      const r = await api.listItems(l);
      box.innerHTML = `<h3>${esc(listTitle(l))}</h3><p class="note">всего: ${r.items.length} · ${FROM[r.source]} · <span class="mono">${esc(r.url)}</span></p>
        <label class="field in-find"><span>Найти</span><input type="search" placeholder="например, youtube" spellcheck="false" autocomplete="off"></label><ol class="in-list"></ol>`;
      const ol = box.querySelector("ol")!, find = box.querySelector("input")!;
      const show = () => {
        const q = find.value.trim().toLowerCase();
        const hit = q ? r.items.filter((x) => x.toLowerCase().includes(q)) : r.items;
        ol.innerHTML = hit.map((x) => `<li title="${esc(x)}">${esc(x)}</li>`).join("") || "<li>ничего не нашлось</li>";
      };
      find.addEventListener("input", show);
      show();
    } catch (e) {
      box.innerHTML = `<h3>${esc(listTitle(l))}</h3><div class="result bad">${esc(String(e))}</div>`;
    }
  }));
  await done;
}

function setsHtml(st: SetsState, editing: string | null) {
  const inRules = (id: string) => st.rules.some((r) => r.kind === "preset" && r.value === id);
  const own = st.sets.map((u) => `<li><span><b>${esc(u.name)}</b><small>адресов: ${u.items.length}${inRules(u.id) ? " · в правилах" : ""}</small></span>
    <span class="acts-inline"><button type="button" class="btn sm" data-set-edit="${u.id}">Изменить</button>
      <button type="button" class="btn sm danger" data-set-del="${u.id}" title="Удалить набор" aria-label="Удалить набор">✕</button></span></li>`).join("");
  const cur = st.sets.find((u) => u.id === editing);
  const built = (st.info?.presets ?? []).map(([id, name, ds, ls]) => {
    const off = st.hidden.includes(id);
    return `<li class="${off ? "off" : ""}"><span><b>${esc(name)}</b><small>${off ? "скрыт из подборщика" : [ds?.length ? `адресов: ${ds.length}` : "", ls?.length ? "списки" : ""].filter(Boolean).join(" + ")}</small></span>
      <span class="acts-inline"><button type="button" class="btn sm" data-preset-toggle="${id}">${off ? "Вернуть" : "Скрыть"}</button></span></li>`;
  }).join("");
  return `<p>Свой набор — адреса (с поддоменами) и подсети под одним именем: одно правило на всё сразу. Готовые можно скрыть из подборщика — правила с ними продолжат работать.</p>
    <h3 class="set-h">Свои</h3>
    ${own ? `<ol class="set-list">${own}</ol>` : `<p class="note">Пока нет — добавьте ниже.</p>`}
    <div class="set-form">
      <label class="field"><span>Название</span><input id="setName" maxlength="40" placeholder="Например: Игры, Работа" value="${esc(cur?.name ?? "")}" autocomplete="off"></label>
      <label class="field"><span>Адреса и подсети — по одному на строку, можно вставить ссылки</span>
        <textarea id="setItems" class="mono" rows="5" spellcheck="false" placeholder="example.com&#10;cdn.example.net&#10;203.0.113.0/24">${esc(cur?.items.join("\n") ?? "")}</textarea></label>
      <p class="form-err" id="setErr" hidden></p>
      <div class="acts-inline">${cur ? `<button type="button" class="btn" data-set-cancel>Отмена</button>` : ""}
        <button type="button" class="btn primary" data-set-save>${cur ? "Сохранить набор" : "Добавить набор"}</button></div>
    </div>
    <h3 class="set-h">Готовые</h3>
    <ol class="set-list">${built}</ol>
    <p class="note">Всё это войдёт в силу после «Применить».</p>`;
}

/** Окно «Наборы». `change` — наборы поменялись (правки ждут «Применить»). */
export async function manageSets(st: SetsState, change: () => void) {
  let editing: string | null = null;
  const body = $("modalBody");
  const redraw = () => { body.innerHTML = setsHtml(st, editing); };
  const err = (m: string) => { const e = document.getElementById("setErr"); if (e) { e.textContent = m; e.hidden = false; } };
  const onClick = (ev: Event) => {
    const b = (ev.target as HTMLElement).closest<HTMLButtonElement>("button");
    if (!b || !body.contains(b)) return;
    const d = b.dataset;
    if (d.setEdit) { editing = d.setEdit; redraw(); $<HTMLInputElement>("setName").focus(); return; }
    if ("setCancel" in d) { editing = null; redraw(); return; }
    if (d.setDel) {
      const u = st.sets.find((x) => x.id === d.setDel);
      if (u && st.rules.some((r) => r.kind === "preset" && r.value === u.id)) { err(`«${u.name}» есть в правилах — сначала уберите правило`); return; }
      st.sets = st.sets.filter((x) => x.id !== d.setDel);
      if (editing === d.setDel) editing = null;
      change();
      redraw();
      return;
    }
    if (d.presetToggle) {
      const id = d.presetToggle;
      st.hidden = st.hidden.includes(id) ? st.hidden.filter((x) => x !== id) : [...st.hidden, id];
      change();
      redraw();
      return;
    }
    if ("setSave" in d) {
      const name = $<HTMLInputElement>("setName").value.trim();
      const lines = $<HTMLTextAreaElement>("setItems").value.split(/[\s,;]+/).filter(Boolean);
      const bad = lines.filter((l) => !setItem(l));
      const items = [...new Set(lines.map(setItem).filter((x): x is string => !!x))];
      if (!name) return err("Дайте набору название");
      if (bad.length) return err(`Не похоже на адрес или подсеть: ${bad.slice(0, 3).join(", ")}`);
      if (!items.length) return err("Добавьте хотя бы один адрес");
      if (st.sets.some((u) => u.name === name && u.id !== editing)) return err(`Набор «${name}» уже есть`);
      st.sets = editing ? st.sets.map((u) => (u.id === editing ? { ...u, name, items } : u)) : [...st.sets, { id: `u${Date.now().toString(36)}`, name, items }];
      editing = null;
      change();
      redraw();
    }
  };
  body.addEventListener("click", onClick);
  await modal("Наборы", setsHtml(st, editing), null, "Готово");
  body.removeEventListener("click", onClick);
}
