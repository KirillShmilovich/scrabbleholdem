// Sound effects, made with Web Audio so there are no files to load. iPhones
// can't vibrate from a web page, so for them this is the only tap feedback.
// Quiet by design, off with one switch in the menu, and silent when the
// phone's ringer is off.
window.Sound = (() => {
  'use strict';
  const KEY = 'scrabbleHoldem_sound';
  let enabled = true;
  try { enabled = localStorage.getItem(KEY) !== 'off'; } catch { /* private mode */ }

  let ctx = null;
  let master = null;
  let noise = null;

  // Browsers only allow audio after a tap, and iOS suspends it whenever the
  // app goes to the background, so this runs on every touch.
  function unlock() {
    if (!enabled) return;
    try {
      if (!ctx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        // Play alongside the player's own music rather than stopping it.
        if (navigator.audioSession) navigator.audioSession.type = 'ambient';
        ctx = new Ctx();
        master = ctx.createGain();
        master.gain.value = 0.5;
        master.connect(ctx.destination);
        noise = ctx.createBuffer(1, ctx.sampleRate * 0.2, ctx.sampleRate);
        const data = noise.getChannelData(0);
        for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
      }
      if (ctx.state !== 'running') ctx.resume().catch(() => {});
    } catch { ctx = null; }
  }
  document.addEventListener('pointerdown', unlock, { capture: true, passive: true });
  document.addEventListener('keydown', unlock, { capture: true, passive: true });

  function tone(freq, { at = 0, dur = 0.12, type = 'sine', gain = 0.2, to = null } = {}) {
    const t = ctx.currentTime + at;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    if (to) osc.frequency.exponentialRampToValueAtTime(to, t + dur);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g).connect(master);
    osc.start(t);
    osc.stop(t + dur + 0.02);
  }

  // A short filtered burst of noise: the "clack" of a tile on wood.
  function clack({ at = 0, freq = 2200, dur = 0.045, gain = 0.35 } = {}) {
    const t = ctx.currentTime + at;
    const src = ctx.createBufferSource();
    const filter = ctx.createBiquadFilter();
    const g = ctx.createGain();
    src.buffer = noise;
    filter.type = 'bandpass';
    filter.frequency.value = freq;
    filter.Q.value = 1.4;
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(filter).connect(g).connect(master);
    src.start(t, Math.random() * 0.1, dur + 0.02);
  }

  const SOUNDS = {
    // Rises a little with each letter, so a long word sounds like progress.
    place: (n = 0) => { clack({ freq: 2000 + n * 130 }); tone(300 + n * 28, { dur: 0.06, gain: 0.09, type: 'triangle' }); },
    lift: () => { clack({ freq: 1400, gain: 0.22 }); },
    shuffle: () => { for (let i = 0; i < 5; i++) clack({ at: i * 0.035, freq: 1500 + Math.random() * 1200, gain: 0.2 }); },
    deal: (wait = 0) => { for (let i = 0; i < 8; i++) clack({ at: wait + 0.05 + i * 0.055 + (i > 4 ? 0.1 : 0), freq: 1700 + (i > 4 ? 500 : 0), gain: 0.22 }); },
    lock: () => { tone(523, { dur: 0.13, gain: 0.16, type: 'triangle' }); tone(784, { at: 0.09, dur: 0.22, gain: 0.16, type: 'triangle' }); },
    halved: () => { tone(620, { dur: 0.22, gain: 0.12, type: 'triangle', to: 310 }); },
    tick: () => { tone(880, { dur: 0.05, gain: 0.1, type: 'square' }); },
    count: () => { tone(440, { dur: 0.12, gain: 0.14, type: 'triangle' }); },
    go: () => { tone(880, { dur: 0.3, gain: 0.16, type: 'triangle' }); },
    nope: () => { tone(200, { dur: 0.16, gain: 0.14, type: 'triangle', to: 150 }); },
    reveal: () => { tone(392, { dur: 0.16, gain: 0.12, type: 'triangle' }); tone(494, { at: 0.1, dur: 0.22, gain: 0.12, type: 'triangle' }); },
    win: () => { [523, 659, 784, 1047].forEach((f, i) => tone(f, { at: i * 0.09, dur: 0.26, gain: 0.15, type: 'triangle' })); },
  };

  return {
    play(name, arg) {
      if (!enabled || !ctx || ctx.state !== 'running' || document.visibilityState !== 'visible') return;
      try { SOUNDS[name]?.(arg); } catch { /* never let a sound break the game */ }
    },
    get enabled() { return enabled; },
    set enabled(on) {
      enabled = !!on;
      try { localStorage.setItem(KEY, enabled ? 'on' : 'off'); } catch { /* private mode */ }
      if (enabled) unlock();
    },
  };
})();
