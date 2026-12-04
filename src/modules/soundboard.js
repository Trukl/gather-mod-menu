// Soundboard: your own sounds, played into the audio Gather sends, so everyone
// who hears you hears them too, with or without the mod. Gather's mic track
// leaves its noise filter as the track of a WebRTC sender: while a sound plays,
// that sender carries a mix of the track and the sound, and gets Gather's track
// back right after. The sound files stay in this browser (IndexedDB).
window.__gatherMods.define("soundboard", (ctx) => {
  const { GD, escapeHtml, readJson, writeJson, flash } = ctx;
  const SETTINGS_KEY = "gathermodv2:soundboard";
  const DB_NAME = "gathermodv2-soundboard";
  const STORE = "sounds";
  const MAX_BYTES = 3 * 1024 * 1024;
  const MAX_SECONDS = 60;
  const MAX_NAME = 40;
  const WATCH_MS = 100;
  // Gather's track goes back on the sender a little after the last sound, so its tail isn't cut.
  const RELEASE_MS = 150;

  const settings = { volume: 0.6, ...readJson(SETTINGS_KEY, {}) };
  let sounds = [];
  let message = "";

  // ===================
  // Sound files
  // ===================
  let dbPromise = null;
  function db() {
    dbPromise ??= new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "id" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return dbPromise;
  }
  async function inStore(mode, run) {
    const tx = (await db()).transaction(STORE, mode);
    const request = run(tx.objectStore(STORE));
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }
  ctx.onCleanup(() =>
    dbPromise?.then(
      (d) => d.close(),
      () => {},
    ),
  );

  async function addFiles(files) {
    const errors = [];
    for (const file of files) {
      const name =
        file.name
          .replace(/\.[^.]+$/, "")
          .trim()
          .slice(0, MAX_NAME) || "Sound";
      if (file.size > MAX_BYTES) {
        errors.push(`${name}: over 3 MB`);
        continue;
      }
      const bytes = await file.arrayBuffer();
      let buffer;
      try {
        buffer = await audioGraph().context.decodeAudioData(bytes.slice(0));
      } catch {
        errors.push(`${name}: not an audio file this browser can play`);
        continue;
      }
      if (buffer.duration > MAX_SECONDS) {
        errors.push(`${name}: longer than ${MAX_SECONDS} s`);
        continue;
      }
      const sound = {
        id: crypto.randomUUID(),
        name,
        bytes,
        duration: buffer.duration,
        addedAt: Date.now(),
      };
      await inStore("readwrite", (s) => s.put(sound));
      sounds.push(sound);
    }
    message = errors.join(" · ");
    renderList();
  }
  async function removeSound(id) {
    for (const [source, soundId] of playing) if (soundId === id) source.stop();
    await inStore("readwrite", (s) => s.delete(id));
    sounds = sounds.filter((s) => s.id !== id);
    renderList();
  }

  // ===================
  // Mixing into what Gather sends
  // ===================
  let audio = null;
  function audioGraph() {
    if (!audio) {
      const context = new AudioContext();
      const bus = context.createGain();
      const out = context.createMediaStreamDestination();
      bus.connect(context.destination);
      bus.connect(out);
      audio = { context, bus, out, track: out.stream.getAudioTracks()[0], mic: null };
    }
    audio.bus.gain.value = settings.volume;
    return audio;
  }

  // Gather's audio senders, each with the track Gather gave it (null while muted).
  const senders = new Map();
  // The sender carrying the sounds, and Gather's track to give back.
  let live = null;
  const pcProto = RTCPeerConnection.prototype;
  const senderProto = RTCRtpSender.prototype;
  const native = {
    addTransceiver: pcProto.addTransceiver,
    addTrack: pcProto.addTrack,
    getStats: pcProto.getStats,
    replaceTrack: senderProto.replaceTrack,
  };
  function adopt(sender, track) {
    if (track?.kind === "audio" && track !== audio?.track) senders.set(sender, track);
  }
  // These run inside Gather's WebRTC calls: an error must never reach them.
  function safely(fn) {
    try {
      fn();
    } catch (e) {
      console.error("[GatherMods] soundboard", e);
    }
  }
  pcProto.addTransceiver = function (trackOrKind, init) {
    const transceiver = native.addTransceiver.call(this, trackOrKind, init);
    safely(() => typeof trackOrKind === "object" && adopt(transceiver.sender, trackOrKind));
    return transceiver;
  };
  pcProto.addTrack = function (track, ...streams) {
    const sender = native.addTrack.call(this, track, ...streams);
    safely(() => adopt(sender, track));
    return sender;
  };
  // Gather reads the stats of its connections every second: this finds the
  // senders it made before the mod started.
  pcProto.getStats = function (...args) {
    safely(() => {
      for (const sender of this.getSenders()) if (!senders.has(sender)) adopt(sender, sender.track);
    });
    return native.getStats.apply(this, args);
  };
  // Gather swaps tracks to mute (null) and on device changes: its call wins.
  senderProto.replaceTrack = function (track) {
    safely(() => {
      if (live?.sender === this) release(false);
      if (senders.has(this) || track?.kind === "audio") senders.set(this, track);
    });
    return native.replaceTrack.call(this, track);
  };

  const micOn = () => GD().Repos.localMediaSelfInfo?.ownAudioEnabled === true;
  // Gather turns its track off when muted or when nobody is close enough to hear.
  function heardBy() {
    if (!micOn()) return null;
    let found = null;
    for (const [sender, track] of senders)
      if (track?.readyState === "live" && track.enabled) found = sender;
    return found;
  }
  function carry(sender) {
    const track = senders.get(sender);
    audio.mic = audio.context.createMediaStreamSource(new MediaStream([track]));
    audio.mic.connect(audio.out);
    live = { sender, track };
    native.replaceTrack.call(sender, audio.track).catch(() => release());
  }
  function release(giveBack = true) {
    if (!live) return;
    const { sender, track } = live;
    live = null;
    audio.mic.disconnect();
    audio.mic = null;
    if (giveBack && sender.track === audio.track)
      native.replaceTrack.call(sender, track).catch(() => {});
  }

  // ===================
  // Playing
  // ===================
  const playing = new Map();
  let watchTimer = 0;
  let releaseTimer = 0;
  function sync() {
    if (!playing.size) {
      if (live && !releaseTimer)
        releaseTimer = setTimeout(() => {
          releaseTimer = 0;
          if (!playing.size) release();
        }, RELEASE_MS);
      return;
    }
    clearTimeout(releaseTimer);
    releaseTimer = 0;
    const target = heardBy();
    if (live && live.sender !== target) release();
    if (target && !live) carry(target);
  }
  function watch() {
    watchTimer ||= setInterval(() => {
      sync();
      renderStatus();
      if (playing.size || live) return;
      clearInterval(watchTimer);
      watchTimer = 0;
    }, WATCH_MS);
  }
  async function play(sound) {
    const { context, bus } = audioGraph();
    if (context.state !== "running") await context.resume();
    // Decoded audio weighs 23 MB a minute: decoded again at each play rather than kept.
    const buffer = await context.decodeAudioData(sound.bytes.slice(0));
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(bus);
    source.onended = () => {
      playing.delete(source);
      sync();
      renderList();
    };
    playing.set(source, sound.id);
    source.start();
    message = "";
    sync();
    watch();
    renderList();
  }
  const stopAll = () => [...playing.keys()].forEach((source) => source.stop());

  ctx.onCleanup(() => {
    clearInterval(watchTimer);
    clearTimeout(releaseTimer);
    playing.clear();
    release();
    Object.assign(pcProto, {
      addTransceiver: native.addTransceiver,
      addTrack: native.addTrack,
      getStats: native.getStats,
    });
    senderProto.replaceTrack = native.replaceTrack;
    audio?.context.close();
  });

  // ===================
  // Panel
  // ===================
  let root = null;
  const seconds = (s) => (s < 10 ? s.toFixed(1) : Math.round(s)) + " s";
  function statusText() {
    if (message) return message;
    if (live) return "Playing to everyone who hears you";
    if (playing.size)
      return micOn()
        ? "Nobody can hear you right now: only you hear it"
        : "Your mic is off: only you hear it";
    return sounds.length
      ? "Click a sound to play it. Everyone who hears you hears it too, with or without the mod, while your mic is on."
      : "Add audio files from your computer (mp3, wav, ogg…). They stay in this browser.";
  }
  function renderStatus() {
    if (!root?.isConnected) return;
    const text = statusText();
    const note = root.querySelector("#gm-sb-status");
    if (note.textContent !== text) note.textContent = text;
    root.querySelector("#gm-sb-stop").disabled = !playing.size;
  }
  function renderList() {
    if (!root?.isConnected) return;
    const on = new Set(playing.values());
    const list = root.querySelector("#gm-sb-list");
    list.innerHTML = sounds.length
      ? sounds
          .map(
            (s) =>
              `<div class="gm-item${on.has(s.id) ? " is-on" : ""}" data-id="${escapeHtml(s.id)}" title="Click to play"><i class="gm-i" data-i="play"></i><div class="gm-item-text"><span class="gm-item-title">${escapeHtml(s.name)}</span></div><span class="gm-tail hide-on-hover">${seconds(s.duration)}</span><div class="gm-actions"><button class="gm-iconbtn gm-danger" data-del="${escapeHtml(s.id)}" title="Delete"><i class="gm-i" data-i="trash-2"></i></button></div></div>`,
          )
          .join("")
      : '<div class="gm-empty">No sounds yet</div>';
    const find = (id) => sounds.find((s) => s.id === id);
    list.querySelectorAll(".gm-item").forEach((row) => {
      row.onclick = () =>
        play(find(row.dataset.id)).catch((e) => {
          message = "Could not play it: " + (e?.message || e);
          renderStatus();
        });
    });
    list.querySelectorAll("[data-del]").forEach((button) => {
      button.onclick = (e) => {
        e.stopPropagation();
        removeSound(button.dataset.del);
      };
    });
    renderStatus();
  }

  inStore("readonly", (s) => s.getAll()).then(
    (list) => {
      sounds = list.sort((a, b) => a.addedAt - b.addedAt);
      renderList();
    },
    (e) => {
      message = "Your sounds could not be loaded: " + (e?.message || e);
      renderStatus();
    },
  );

  ctx.style(`
    #gather-mods-panel .gm-sb-range { width:132px; flex:none; margin:0; accent-color:var(--gm-accent); }
  `);
  ctx.section({
    title: "Soundboard",
    status: () => (live ? "On air" : playing.size ? "Playing" : null),
    html: `
      <div class="gm-btn-row">
        <button class="gm-btn" id="gm-sb-add" title="Audio files from your computer: mp3, wav, ogg… up to 3 MB and ${MAX_SECONDS} s each"><i class="gm-i" data-i="plus"></i>Add sounds</button>
        <button class="gm-btn" id="gm-sb-stop" title="Stop every sound playing"><i class="gm-i" data-i="pause"></i>Stop</button>
      </div>
      <input type="file" id="gm-sb-input" accept="audio/*" multiple hidden />
      <div class="gm-prop"><span>Volume</span><input class="gm-sb-range" id="gm-sb-volume" type="range" min="0" max="1" step="0.05" /></div>
      <div class="gm-list" id="gm-sb-list"></div>
      <div class="gm-note"><i class="gm-i sm" data-i="megaphone"></i><span id="gm-sb-status"></span></div>`,
    mount(el) {
      root = el;
      const input = el.querySelector("#gm-sb-input");
      el.querySelector("#gm-sb-add").onclick = () => input.click();
      input.onchange = () => {
        const files = [...input.files];
        input.value = "";
        addFiles(files).catch((e) => {
          message = "Could not add it: " + (e?.message || e);
          renderStatus();
        });
      };
      el.querySelector("#gm-sb-stop").onclick = stopAll;
      const volume = el.querySelector("#gm-sb-volume");
      volume.value = settings.volume;
      volume.addEventListener("keydown", (e) => e.stopPropagation());
      volume.addEventListener("input", () => {
        settings.volume = Number(volume.value);
        writeJson(SETTINGS_KEY, settings);
        if (audio) audio.bus.gain.value = settings.volume;
      });
      renderList();
    },
  });
});
