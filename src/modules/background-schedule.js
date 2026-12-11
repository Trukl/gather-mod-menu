// Background schedule: switches your camera background at the times you set
// (a day version from 08:00, a night version from 17:00…), or plays several
// backgrounds in turn, every few seconds, until the next time. Everyone sees
// it, with or without the mod. A time slot starts the way Gather's own picker
// does (avSettings.setVideoEffect, which Gather saves and reports to its
// analytics); a slideshow's next frames only set avSettings.videoEffect, which
// Gather's camera pipeline follows, so they are neither saved nor reported.
// A background picked by hand in Gather stays until the next time. Slots keep
// the background's id, not its URL: the URLs of uploaded images are signed for
// a day, and Gather renews them.
window.__gatherMods.define("background-schedule", (ctx) => {
  const { GD, escapeHtml, readJson, writeJson } = ctx;
  const SETTINGS_KEY = "gathermodv2:backgroundSchedule";
  // The slot start (day and slot) already applied, so a reload or a background
  // picked by hand in the meantime doesn't trigger it again.
  const APPLIED_KEY = "gathermodv2:backgroundScheduleApplied";
  const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
  const DEFAULT_TIMES = ["08:00", "17:00"];
  // Seconds between two backgrounds of a slideshow.
  const EVERY = { min: 0.5, max: 3600, default: 1 };
  const NONE = "None";
  const BLUR = "Blur";
  const CUSTOM = "CustomImage";
  const DEFAULT = "DefaultImage";
  const FOREGROUND_ONLY = "ForegroundOnly";

  const av = () => GD().Repos.avSettings;
  const cameraOn = () => GD().Repos.localMediaSelfInfo?.ownVideoEnabled === true;
  // Gather's choices: its own images, then the ones uploaded in this space.
  function backgrounds() {
    try {
      return av().virtualBackgrounds ?? [];
    } catch {
      return [];
    }
  }
  // A background as the slots keep it: null for none, { type } for blur,
  // { type, fileId } for an image. Gather turns "None" into ForegroundOnly
  // when its smoothing is on.
  function toRef(effect) {
    if (!effect || effect.type === FOREGROUND_ONLY) return null;
    if (effect.type === BLUR) return { type: BLUR };
    return { type: effect.type, fileId: effect.fileId };
  }
  const sameRef = (a, b) => (a?.type ?? NONE) === (b?.type ?? NONE) && a?.fileId === b?.fileId;
  const newId = () => Math.random().toString(36).slice(2, 10);
  const validEvery = (s) => Number.isFinite(s) && s >= EVERY.min && s <= EVERY.max;

  // A slot shows its frames in turn, every `every` seconds; one frame is a
  // plain background. Slots saved before slideshows had a single `ref`.
  function cleanSlot(s) {
    if (!s || !TIME_RE.test(s.time)) return null;
    const frames = Array.isArray(s.frames) && s.frames.length ? s.frames : [s.ref ?? null];
    const every = Number(s.every);
    return { id: s.id || newId(), time: s.time, frames, every: validEvery(every) ? every : EVERY.default };
  }
  const stored = readJson(SETTINGS_KEY, null);
  const settings = {
    enabled: stored?.enabled ?? true,
    // First start: two slots with the current background, to change.
    slots: Array.isArray(stored?.slots)
      ? stored.slots.map(cleanSlot).filter(Boolean)
      : DEFAULT_TIMES.map((time) => cleanSlot({ time, frames: [toRef(av().videoEffect)] })),
  };
  const save = () => writeJson(SETTINGS_KEY, settings);
  save();

  // ===================
  // Schedule
  // ===================
  const minutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const sorted = () => settings.slots.slice().sort((a, b) => minutes(a.time) - minutes(b.time));
  const dayKey = (d) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  // The slot running now (before the first time of the day, it is the last
  // slot of the day before) and the next one. At equal times the slot listed
  // last wins.
  function current(now = new Date()) {
    const slots = sorted();
    if (!slots.length) return null;
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    let index = slots.findLastIndex((s) => minutes(s.time) <= nowMinutes);
    const day = new Date(now);
    if (index === -1) {
      index = slots.length - 1;
      day.setDate(day.getDate() - 1);
    }
    const slot = slots[index];
    return { slot, next: slots[(index + 1) % slots.length], key: `${dayKey(day)}|${slot.id}` };
  }

  // The effect to give Gather for a background, or why it can't yet.
  function resolve(ref) {
    if (!ref) return { effect: undefined };
    if (ref.type === BLUR) return { effect: { type: BLUR } };
    const found = backgrounds().find((b) => b.type === ref.type && b.fileId === ref.fileId);
    if (!found) return { missing: true };
    // An uploaded image has no URL until Gather has fetched it.
    if (!found.imageUrl) return { loading: true };
    return { effect: { ...found } };
  }
  // The background a slot shows now: in a slideshow, the frame due (frames
  // follow the clock), or the next one that is ready.
  function due(slot) {
    const count = slot.frames.length;
    const first = count > 1 ? Math.floor(Date.now() / (slot.every * 1000)) % count : 0;
    let loading = false;
    for (let i = 0; i < count; i++) {
      const ref = slot.frames[(first + i) % count];
      const found = resolve(ref);
      if ("effect" in found) return { ref, effect: found.effect };
      loading ||= found.loading;
    }
    return loading ? { loading } : { missing: true };
  }
  const isFrame = (slot, effect) => slot.frames.some((f) => sameRef(f, toRef(effect)));

  let problem = "";
  // A slot starting: its background through Gather's own setter.
  function check() {
    problem = "";
    if (!settings.enabled) return;
    const now = current();
    if (!now || localStorage.getItem(APPLIED_KEY) === now.key) return;
    const target = due(now.slot);
    if (target.missing) {
      problem =
        now.slot.frames.length > 1
          ? `The backgrounds of ${now.slot.time} are no longer among yours: pick others.`
          : `${label(now.slot.frames[0])} is no longer among your backgrounds: pick another one for ${now.slot.time}.`;
      return;
    }
    if (target.loading) return;
    try {
      if (!isFrame(now.slot, av().videoEffect)) av().setVideoEffect(target.effect);
      localStorage.setItem(APPLIED_KEY, now.key);
    } catch (e) {
      problem = "Could not change your background: " + (e?.message || e);
    }
  }

  // The slideshow of the slot running now, once started, and why it is paused:
  // "camera" while the camera is off (nobody sees it), "picked" when a
  // background outside the slideshow was picked in Gather (until the next time).
  function slideshow() {
    if (!settings.enabled) return null;
    const now = current();
    if (!now || now.slot.frames.length < 2 || localStorage.getItem(APPLIED_KEY) !== now.key)
      return null;
    const paused = !isFrame(now.slot, av().videoEffect) ? "picked" : cameraOn() ? "" : "camera";
    return { slot: now.slot, paused };
  }
  let frameTimer = 0;
  function animate() {
    clearTimeout(frameTimer);
    frameTimer = 0;
    const show = slideshow();
    if (!show || show.paused) return;
    const target = due(show.slot);
    if ("ref" in target && !sameRef(toRef(av().videoEffect), target.ref)) {
      try {
        // What setVideoEffect does with "None" while smoothing is on.
        av().videoEffect =
          target.effect ?? (av().smoothingEnabled ? { type: FOREGROUND_ONLY } : undefined);
      } catch (e) {
        console.error("[GatherMods] background-schedule", e);
        return;
      }
    }
    // Wakes on the next frame boundary of the clock, so frames don't drift.
    const ms = show.slot.every * 1000;
    frameTimer = setTimeout(animate, ms - (Date.now() % ms) + 10);
  }
  ctx.onCleanup(() => clearTimeout(frameTimer));
  // A paused slideshow plays again within a tick (camera turned on).
  ctx.onTick(() => {
    check();
    if (!frameTimer) animate();
    renderStatus();
  });

  // Applies the slot running now again if an edit changed it or its
  // backgrounds, as if it had just started. Other edits leave it as it is.
  function edit(change) {
    const signature = () => {
      const now = current();
      return now ? now.key + JSON.stringify(now.slot.frames) : "";
    };
    const before = signature();
    change();
    save();
    if (signature() !== before) localStorage.removeItem(APPLIED_KEY);
    check();
    animate();
  }

  // ===================
  // Panel
  // ===================
  function label(ref) {
    if (!ref) return NONE;
    if (ref.type === BLUR) return BLUR;
    const list = backgrounds();
    if (ref.type === CUSTOM) {
      const index = list.filter((b) => b.type === CUSTOM).findIndex((b) => b.fileId === ref.fileId);
      return index === -1 ? "Deleted image" : `Your image ${index + 1}`;
    }
    const found = list.find((b) => b.type === ref.type && b.fileId === ref.fileId);
    return found ? String(found.name ?? found.fileId).replace(/_/g, " ") : "Unknown background";
  }
  const seconds = (s) => `${s} s`;
  const shortLabel = (slot) =>
    slot.frames.length > 1 ? `Slideshow · ${seconds(slot.every)}` : label(slot.frames[0]);
  const describe = (slot) =>
    slot.frames.length > 1
      ? `a slideshow of ${slot.frames.length} backgrounds, every ${seconds(slot.every)}`
      : label(slot.frames[0]);
  // The picker's tiles load as they scroll into view (Gather has about 50 images).
  function tile(ref, extra = "", lazy = false, badge = "") {
    const url = ref?.type === CUSTOM || ref?.type === DEFAULT ? resolve(ref).effect?.imageUrl : "";
    const inner = url
      ? `<img src="${escapeHtml(url)}" alt=""${lazy ? ' loading="lazy"' : ""} />`
      : `<span>${ref?.type === BLUR ? BLUR : ref ? "…" : NONE}</span>`;
    return `<span class="gm-bs-tile${ref?.type === BLUR ? " gm-bs-blur" : ""}${extra}">${inner}${badge}</span>`;
  }

  let root = null;
  let picking = null;
  let slideshowMode = false;
  function statusText() {
    if (problem) return problem;
    if (!settings.slots.length) return "Add a time to switch your camera background.";
    if (!settings.enabled) return "Off: your background stays as it is.";
    const now = current();
    const show = slideshow();
    const pause =
      show?.paused === "camera"
        ? " Paused while your camera is off."
        : show?.paused === "picked"
          ? " Stopped: you picked another background in Gather."
          : "";
    const next = now.next === now.slot ? "" : ` Next: ${describe(now.next)} at ${now.next.time}.`;
    return `Now: ${describe(now.slot)} since ${now.slot.time}.${pause}${next} A background picked in Gather stays until the next switch.`;
  }
  function renderStatus() {
    if (!root?.isConnected) return;
    const note = root.querySelector("#gm-bs-status");
    const text = statusText();
    if (note.textContent !== text) note.textContent = text;
    note.parentElement.classList.toggle("gm-err", !!problem);
    const active = settings.enabled ? current()?.slot.id : null;
    root.querySelectorAll(".gm-bs-slot").forEach((row) => {
      row.classList.toggle("is-on", row.dataset.id === active);
    });
  }
  function renderPicker(slot) {
    const list = backgrounds();
    // One background: the slot's own is outlined. Slideshow: its frames are
    // outlined and numbered in playing order.
    const choice = (ref, title) => {
      const order = slot.frames.findIndex((f) => sameRef(f, ref));
      const on = slideshowMode ? order !== -1 : slot.frames.length === 1 && order === 0;
      const badge =
        slideshowMode && order !== -1 ? `<span class="gm-bs-order">${order + 1}</span>` : "";
      return `<button class="gm-bs-choice" data-ref="${escapeHtml(JSON.stringify(ref))}" title="${escapeHtml(title)}">${tile(ref, on ? " on" : "", true, badge)}</button>`;
    };
    const customs = list.filter((b) => b.type === CUSTOM);
    const defaults = list.filter((b) => b.type === DEFAULT);
    return `<div class="gm-bs-picker" data-slot="${escapeHtml(slot.id)}">
      <div class="gm-seg" id="gm-bs-mode"><button data-mode="one" class="${slideshowMode ? "" : "on"}">One background</button><button data-mode="slideshow" class="${slideshowMode ? "on" : ""}">Slideshow</button></div>
      ${
        slideshowMode
          ? `<div class="gm-prop"><span>Change every</span><label class="gm-field"><input class="gm-input" id="gm-bs-every" type="number" min="${EVERY.min}" max="${EVERY.max}" step="0.5" value="${slot.every}" /><span class="gm-unit">s</span></label></div>
             <div class="gm-hint">Click backgrounds in the order they play, click one again to take it out. They play in turn until the next time.</div>`
          : ""
      }
      <div class="gm-bs-grid">${choice(null, NONE)}${choice({ type: BLUR }, BLUR)}</div>
      <div class="gm-sub">Your images</div>
      ${
        customs.length
          ? `<div class="gm-bs-grid">${customs.map((b) => choice(toRef(b), label(toRef(b)))).join("")}</div>`
          : '<div class="gm-empty">Upload images in Gather’s camera settings (Background effects): they show up here.</div>'
      }
      <div class="gm-sub">Gather’s</div>
      <div class="gm-bs-grid">${defaults.map((b) => choice(toRef(b), label(toRef(b)))).join("")}</div>
    </div>`;
  }
  function renderList() {
    if (!root?.isConnected) return;
    const list = root.querySelector("#gm-bs-list");
    // The open picker keeps its scroll while backgrounds are added to a slideshow.
    const oldPicker = list.querySelector(".gm-bs-picker");
    const scroll = oldPicker?.dataset.slot === picking ? oldPicker.scrollTop : 0;
    root.querySelector("#gm-bs-toggle").checked = settings.enabled;
    list.innerHTML = settings.slots.length
      ? sorted()
          .map(
            (s) =>
              `<div class="gm-item gm-bs-slot" data-id="${escapeHtml(s.id)}"><input class="gm-input gm-bs-time" type="time" step="60" value="${escapeHtml(s.time)}" title="From this time" /><button class="gm-bs-pick" title="${escapeHtml(describe(s).replace(/^a /, "A "))}: click to change">${tile(s.frames[0], s.frames.length > 1 ? " gm-bs-stack" : "")}<span class="gm-item-title">${escapeHtml(shortLabel(s))}</span></button><div class="gm-actions"><button class="gm-iconbtn gm-danger" data-del title="Remove this time"><i class="gm-i" data-i="trash-2"></i></button></div></div>${picking === s.id ? renderPicker(s) : ""}`,
          )
          .join("")
      : '<div class="gm-empty">No times yet</div>';
    list.querySelectorAll(".gm-bs-slot").forEach((row) => {
      const slot = settings.slots.find((s) => s.id === row.dataset.id);
      const time = row.querySelector(".gm-bs-time");
      time.addEventListener("keydown", (e) => e.stopPropagation());
      // The list is sorted again once the field is left, not while typing, and
      // only when the order changed: rebuilding it would drop the click that
      // took the focus away.
      time.addEventListener("change", () => {
        if (!TIME_RE.test(time.value)) return;
        edit(() => (slot.time = time.value));
        renderStatus();
      });
      time.addEventListener("blur", () => {
        const shown = [...list.querySelectorAll(".gm-bs-slot")].map((r) => r.dataset.id).join();
        if (shown !== sorted().map((s) => s.id).join()) renderList();
      });
      row.querySelector(".gm-bs-pick").onclick = () => {
        picking = picking === slot.id ? null : slot.id;
        slideshowMode = slot.frames.length > 1;
        renderList();
      };
      row.querySelector("[data-del]").onclick = () => {
        edit(() => (settings.slots = settings.slots.filter((s) => s !== slot)));
        if (picking === slot.id) picking = null;
        renderList();
      };
    });
    const slot = settings.slots.find((s) => s.id === picking);
    const picker = list.querySelector(".gm-bs-picker");
    if (slot && picker) {
      picker.scrollTop = scroll;
      // Switching to "One background" changes nothing until one is clicked.
      picker.querySelectorAll("#gm-bs-mode button").forEach((button) => {
        button.onclick = () => {
          slideshowMode = button.dataset.mode === "slideshow";
          renderList();
        };
      });
      const every = picker.querySelector("#gm-bs-every");
      every?.addEventListener("keydown", (e) => e.stopPropagation());
      // Only the slot's label is updated: rebuilding the list here would drop
      // the click that took the focus away.
      every?.addEventListener("change", () => {
        const value = Math.round(Number(every.value) * 10) / 10;
        if (!validEvery(value)) {
          every.value = slot.every;
          return;
        }
        edit(() => (slot.every = value));
        const title = list.querySelector(`.gm-bs-slot[data-id="${CSS.escape(slot.id)}"] .gm-item-title`);
        if (title) title.textContent = shortLabel(slot);
        renderStatus();
      });
      picker.querySelectorAll(".gm-bs-choice").forEach((button) => {
        button.onclick = () => {
          const ref = JSON.parse(button.dataset.ref);
          if (!slideshowMode) {
            edit(() => (slot.frames = [ref]));
            picking = null;
          } else {
            const at = slot.frames.findIndex((f) => sameRef(f, ref));
            if (at === -1) edit(() => slot.frames.push(ref));
            else if (slot.frames.length > 1) edit(() => slot.frames.splice(at, 1));
          }
          renderList();
        };
      });
    }
    renderStatus();
  }
  function addSlot() {
    const taken = new Set(settings.slots.map((s) => s.time));
    const last = sorted().at(-1);
    let hour = last ? (Number(last.time.slice(0, 2)) + 1) % 24 : 12;
    for (let i = 0; i < 24 && taken.has(`${String(hour).padStart(2, "0")}:00`); i++)
      hour = (hour + 1) % 24;
    const slot = cleanSlot({
      time: `${String(hour).padStart(2, "0")}:00`,
      frames: [toRef(av().videoEffect)],
    });
    edit(() => settings.slots.push(slot));
    picking = slot.id;
    slideshowMode = false;
    renderList();
  }

  ctx.style(`
    #gather-mods-panel .gm-bs-slot { gap:6px; padding-left:4px; }
    #gather-mods-panel .gm-bs-time { width:80px; flex:none; height:28px; padding:0 6px; }
    #gather-mods-panel .gm-bs-pick { display:flex; align-items:center; gap:8px; flex:1; min-width:0; height:28px; padding:0; border:0;
      background:none; text-align:left; cursor:pointer; }
    #gather-mods-panel .gm-bs-tile { position:relative; display:grid; place-items:center; width:40px; height:24px; flex:none; overflow:hidden;
      border-radius:5px; background:var(--gm-fill-2); font-size:10px; font-weight:500; color:var(--gm-text-2); }
    #gather-mods-panel .gm-bs-tile img { width:100%; height:100%; object-fit:cover; }
    #gather-mods-panel .gm-bs-tile.gm-bs-blur span { filter:blur(.6px); }
    #gather-mods-panel .gm-bs-tile.gm-bs-stack { overflow:visible; box-shadow:3px -3px 0 -1px var(--gm-fill-2); }
    #gather-mods-panel .gm-bs-tile.gm-bs-stack img { border-radius:5px; }
    #gather-mods-panel .gm-bs-order { position:absolute; top:3px; left:3px; min-width:15px; height:15px; padding:0 4px; border-radius:8px;
      background:var(--gm-accent); color:var(--gm-on-accent); font-size:10px; font-weight:600; line-height:15px; text-align:center; }
    #gather-mods-panel .gm-bs-picker { display:flex; flex-direction:column; gap:6px; max-height:300px; overflow:auto; margin:2px 0 6px;
      padding:8px; border-radius:10px; background:var(--gm-fill); }
    #gather-mods-panel .gm-bs-picker > * { flex:none; }
    #gather-mods-panel .gm-bs-picker .gm-sub { margin:2px 0 0; }
    #gather-mods-panel .gm-bs-picker .gm-prop { padding:0 0 0 2px; }
    #gather-mods-panel .gm-bs-picker .gm-hint { padding:0 2px; }
    #gather-mods-panel .gm-bs-grid { display:grid; grid-template-columns:repeat(4, 1fr); gap:6px; }
    #gather-mods-panel .gm-bs-choice { padding:0; border:0; background:none; cursor:pointer; }
    #gather-mods-panel .gm-bs-choice .gm-bs-tile { width:100%; height:auto; aspect-ratio:16 / 9; outline:2px solid transparent; outline-offset:-2px; }
    #gather-mods-panel .gm-bs-choice:hover .gm-bs-tile { outline-color:var(--gm-fill-2); }
    #gather-mods-panel .gm-bs-choice .gm-bs-tile.on { outline-color:var(--gm-accent); }
  `);
  ctx.section({
    title: "Background schedule",
    status: () => {
      if (!settings.enabled) return null;
      const now = current();
      if (!now) return null;
      if (slideshow()?.paused === "") return "Slideshow";
      return now.next === now.slot ? "On" : `Until ${now.next.time}`;
    },
    html: `
      <label class="gm-toggle">
        <span class="gm-toggle-text"><span class="gm-toggle-title">Background schedule</span><span class="gm-hint">Switches your camera background at the times below</span></span>
        <input type="checkbox" class="gm-switch" id="gm-bs-toggle" />
      </label>
      <div class="gm-list" id="gm-bs-list"></div>
      <div class="gm-btn-row"><button class="gm-btn" id="gm-bs-add"><i class="gm-i" data-i="clock"></i>Add a time</button></div>
      <div class="gm-note"><i class="gm-i sm" data-i="sun-moon"></i><span id="gm-bs-status"></span></div>`,
    mount(el) {
      root = el;
      el.querySelector("#gm-bs-toggle").addEventListener("change", (e) => {
        settings.enabled = e.target.checked;
        save();
        // Turned on: the slot running now applies right away.
        if (settings.enabled) localStorage.removeItem(APPLIED_KEY);
        check();
        animate();
        renderStatus();
      });
      el.querySelector("#gm-bs-add").onclick = addSlot;
      renderList();
    },
  });
});
