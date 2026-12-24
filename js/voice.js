/**
 * MONEYPULATOR — Voice Layer
 * Speech recognition (webkitSpeechRecognition / SpeechRecognition) + speech synthesis.
 * Touch-friendly mic button, barge-in stop, waveform pulse while listening.
 */
'use strict';
window.MP = window.MP || {};

MP.Voice = (() => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  let recognition = null;
  let listening = false;
  const synth = window.speechSynthesis;
  const stopFns = [];
  const onStateChange = [];

  function notify(state) { onStateChange.forEach(fn => fn(state)); }

  function supported() { return !!SR; }

  function init() {
    if (!SR) return null;
    recognition = new SR();
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.lang = 'en-US';
    recognition.onstart = () => { listening = true; notify('listening'); };
    recognition.onerror = (e) => { listening = false; notify('error:' + e.error); };
    recognition.onend = () => { listening = false; notify('idle'); };
    return recognition;
  }

  function listen(onFinal, onInterim) {
    if (!recognition) init();
    if (!recognition) { notify('unsupported'); return false; }
    if (listening) recognition.stop();
    recognition.onresult = (ev) => {
      let interim = '', final = '';
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const r = ev.results[i];
        if (r.isFinal) final += r[0].transcript; else interim += r[0].transcript;
      }
      if (interim && onInterim) onInterim(interim);
      if (final && onFinal) onFinal(final.trim());
    };
    try { recognition.start(); } catch (e) { /* already started */ }
    return true;
  }

  function stop() { if (recognition && listening) recognition.stop(); }

  // ---------- TTS ----------
  let voice = null;
  function pickVoice() {
    if (!synth) return;
    const prefs = ['Daniel', 'Google UK English Male', 'Microsoft Guy', 'Alex', 'en-GB', 'en-US'];
    const vs = synth.getVoices() || [];
    for (const p of prefs) {
      const v = vs.find(v => (v.name && v.name.includes(p)) || (v.lang && v.lang === p));
      if (v) { voice = v; return; }
    }
    voice = vs.find(v => v.lang && v.lang.startsWith('en')) || null;
  }
  if (synth) { pickVoice(); synth.onvoiceschanged = pickVoice; }

  function speak(text, { onEnd, onStart } = {}) {
    if (!synth) { onEnd && onEnd(); return; }
    synth.cancel();                     // barge-in: cut current speech
    const u = new SpeechSynthesisUtterance(text);
    if (voice) u.voice = voice;
    u.rate = 1.02; u.pitch = 0.92; u.volume = 1;
    u.onstart = () => { onStart && onStart(); };
    u.onend = () => { onEnd && onEnd(); };
    synth.speak(u);
  }

  function stopSpeaking() { if (synth) synth.cancel(); }

  // ---------- earcon (Howler) ----------
  let howl = null;
  function beep(kind = 'ack') {
    try {
      if (window.Howl) {
        howl = new Howl({ src: ['assets/ack.ogg', 'assets/ack.mp3'] });
        howl.play();
      } else {
        // WebAudio fallback chirp
        const ctx = window.AudioContext ? new AudioContext() : null;
        if (!ctx) return;
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = 'sine'; o.frequency.value = kind === 'ack' ? 880 : 520;
        g.gain.setValueAtTime(0.08, ctx.currentTime);
        g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
        o.connect(g).connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.2);
      }
    } catch (e) { /* audio may be blocked without gesture; ignore */ }
  }

  return { init, listen, stop, speak, stopSpeaking, beep, supported, onStateChange: fn => onStateChange.push(fn) };
})();
