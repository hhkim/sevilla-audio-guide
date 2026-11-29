/*
 * 오디오 재생 모듈 — 화면 코드와 분리되어 있다.
 *
 * 엔진 두 개가 같은 인터페이스를 가진다:
 *   load(source)  : TTS는 대본 텍스트, MP3는 파일 경로
 *   play() / pause() / restart() / seek(0~1) / setRate(r) / stop()
 *   콜백 onState(state)  state = "idle" | "loading" | "playing" | "paused" | "ended" | "error"
 *   콜백 onProgress({ fraction, elapsed, total })  (초 단위)
 *
 * 나중에 MP3로 바꾸려면 guide-data.js 의 각 장소 audio 에 "audio/01.mp3" 처럼 경로만 넣으면 된다.
 * AudioGuide 가 장소마다 audio 가 있으면 MP3 엔진, 없으면 TTS 엔진을 고른다.
 */
(function () {
  "use strict";

  // 한국어 TTS 1배속 기준 대략 초당 글자 수(공백 제외). 예상 재생 시간 계산용.
  var KO_CHARS_PER_SEC = 5.6;

  function estimateSeconds(text) {
    var chars = text.replace(/\s/g, "").length;
    return Math.max(5, Math.round(chars / KO_CHARS_PER_SEC));
  }

  function splitChunks(text) {
    var clean = text.replace(/\s+/g, " ").trim();
    var sentences = clean.match(/[^.!?]+[.!?]*/g) || [clean];
    var out = [];
    sentences.forEach(function (s) {
      s = s.trim();
      if (!s) return;
      if (s.length <= 160) { out.push(s); return; }
      // 긴 문장은 쉼표 단위로 나눈다 (Safari 의 긴 발화 끊김 방지)
      var buf = "";
      (s.match(/[^,]+,?/g) || [s]).forEach(function (p) {
        if ((buf + p).length > 160 && buf) { out.push(buf.trim()); buf = ""; }
        buf += p;
      });
      if (buf.trim()) out.push(buf.trim());
    });
    // 너무 짧은 조각은 앞 조각에 붙인다
    var merged = [];
    out.forEach(function (c) {
      if (merged.length && c.length < 12 && merged[merged.length - 1].length < 150) {
        merged[merged.length - 1] += " " + c;
      } else merged.push(c);
    });
    return merged;
  }

  /* ---------------- 음성 합성(TTS) 엔진 ---------------- */
  function createTtsEngine() {
    var synth = window.speechSynthesis;
    var supported = !!(synth && window.SpeechSynthesisUtterance);
    var cb = { onState: function () {}, onProgress: function () {} };
    var chunks = [], cum = [], totalChars = 1, baseSec = 1;
    var idx = 0, offset = 0, boundary = 0;
    var rate = 1, voice = null, voices = [];
    var state = "idle", gen = 0, chunkStart = 0, timer = null;
    var voiceListeners = [];

    function rankVoice(v) {
      var n = v.name || "";
      var s = 0;
      if (/premium|프리미엄/i.test(n)) s += 30;
      if (/enhanced|향상|고품질|natural|neural/i.test(n)) s += 20;
      if (/yuna|유나/i.test(n)) s += 8;
      if (/google/i.test(n)) s += 6;
      if (v.localService) s += 2;
      if (/ko[-_]KR/i.test(v.lang)) s += 1;
      return s;
    }

    function loadVoices() {
      if (!supported) return;
      voices = synth.getVoices().filter(function (v) { return /^ko/i.test(v.lang); });
      voices.sort(function (a, b) { return rankVoice(b) - rankVoice(a); });
      var saved = null;
      try { saved = localStorage.getItem("guide.voice"); } catch (e) {}
      voice = voices.filter(function (v) { return v.voiceURI === saved; })[0] || voices[0] || null;
      voiceListeners.forEach(function (f) { f(voices, voice); });
    }
    if (supported) {
      loadVoices();
      if (synth.addEventListener) synth.addEventListener("voiceschanged", loadVoices);
      else synth.onvoiceschanged = loadVoices;
    }

    function setState(s) { state = s; cb.onState(s); }

    function currentChar() {
      var len = chunks[idx] ? chunks[idx].length : 0;
      var pos = offset;
      if (state === "playing") {
        var est = offset + ((Date.now() - chunkStart) / 1000) * (totalChars / baseSec) * rate;
        pos = Math.max(boundary, Math.min(est, len));
      }
      return (cum[idx] || 0) + Math.min(pos, len);
    }

    function emitProgress() {
      var total = baseSec / rate;
      var f = state === "ended" ? 1 : Math.min(1, currentChar() / totalChars);
      cb.onProgress({ fraction: f, elapsed: f * total, total: total });
    }

    function startTimer() { stopTimer(); timer = setInterval(emitProgress, 250); }
    function stopTimer() { if (timer) { clearInterval(timer); timer = null; } }

    function speakChunk(cancelFirst) {
      var my = ++gen;
      if (cancelFirst) synth.cancel();
      if (synth.paused) synth.resume();
      var text = chunks[idx].slice(offset);
      var u = new SpeechSynthesisUtterance(text);
      u.lang = "ko-KR";
      if (voice) u.voice = voice;
      u.rate = rate;
      u.pitch = 1;
      var base = offset;
      boundary = offset;
      chunkStart = Date.now();
      u.onstart = function () { if (my === gen) chunkStart = Date.now(); };
      u.onboundary = function (e) {
        if (my === gen && typeof e.charIndex === "number") boundary = base + e.charIndex;
      };
      u.onend = function () {
        if (my !== gen) return;
        idx++; offset = 0; boundary = 0;
        if (idx < chunks.length) speakChunk(false);
        else { idx = chunks.length - 1; offset = chunks[idx].length; stopTimer(); setState("ended"); emitProgress(); }
      };
      u.onerror = function (e) {
        if (my !== gen) return;
        if (e && (e.error === "interrupted" || e.error === "canceled")) return;
        stopTimer(); setState("error");
      };
      try { synth.speak(u); } catch (err) { stopTimer(); setState("error"); }
    }

    // 멈춘 위치를 단어 경계(공백 뒤)로 맞춘다. 조각 끝에 거의 다 왔으면 다음 조각부터.
    function snapOffset(pos) {
      var text = chunks[idx] || "";
      if (pos >= text.length - 2) {
        if (idx < chunks.length - 1) { idx++; return 0; }
        return 0;
      }
      if (pos <= 0) return 0;
      var sp = text.lastIndexOf(" ", pos);
      return sp > 0 ? sp + 1 : 0;
    }

    return {
      kind: "tts",
      get supported() { return supported; },
      get voices() { return voices; },
      get voice() { return voice; },
      onVoices: function (f) { voiceListeners.push(f); f(voices, voice); },
      setVoice: function (uri) {
        voice = voices.filter(function (v) { return v.voiceURI === uri; })[0] || voice;
        try { localStorage.setItem("guide.voice", uri); } catch (e) {}
        if (state === "playing") { offset = snapOffset(boundary); speakChunk(true); }
      },
      bind: function (callbacks) { cb = callbacks; },
      estimate: estimateSeconds,
      load: function (text) {
        chunks = splitChunks(text);
        cum = []; var c = 0;
        chunks.forEach(function (ch) { cum.push(c); c += ch.length; });
        totalChars = Math.max(1, c);
        baseSec = estimateSeconds(text);
        idx = 0; offset = 0; boundary = 0;
        setState("idle"); emitProgress();
      },
      play: function () {
        if (!supported || !chunks.length) return;
        if (state === "ended") { idx = 0; offset = 0; }
        speakChunk(true);
        setState("playing"); startTimer(); emitProgress();
      },
      pause: function () {
        if (state !== "playing") return;
        // speechSynthesis.pause()는 iOS/안드로이드에서 불안정해서 취소 후 위치를 기억한다
        var pos = Math.max(boundary, offset);
        gen++; synth.cancel(); stopTimer();
        offset = snapOffset(pos);
        setState("paused"); emitProgress();
      },
      restart: function () {
        idx = 0; offset = 0; boundary = 0;
        speakChunk(true); setState("playing"); startTimer(); emitProgress();
      },
      seek: function (f) {
        var target = Math.max(0, Math.min(0.999, f)) * totalChars;
        idx = 0;
        for (var i = 0; i < cum.length; i++) if (cum[i] <= target) idx = i;
        offset = 0; boundary = 0;
        if (state === "playing") speakChunk(true);
        else if (state === "ended") setState("paused");
        emitProgress();
      },
      setRate: function (r) {
        rate = r;
        if (state === "playing") { offset = snapOffset(Math.max(boundary, offset)); speakChunk(true); }
        emitProgress();
      },
      stop: function () {
        gen++; if (supported) synth.cancel(); stopTimer();
        idx = 0; offset = 0; boundary = 0;
        setState("idle"); emitProgress();
      },
      get state() { return state; }
    };
  }

  /* ---------------- MP3 엔진 ---------------- */
  function createMp3Engine() {
    var audio = new Audio();
    audio.preload = "none";
    var cb = { onState: function () {}, onProgress: function () {} };
    var state = "idle", rate = 1;
    function setState(s) { state = s; cb.onState(s); }
    function emit() {
      var total = isFinite(audio.duration) ? audio.duration / rate : 0;
      var f = audio.duration ? audio.currentTime / audio.duration : 0;
      cb.onProgress({ fraction: f, elapsed: audio.currentTime / rate, total: total });
    }
    audio.addEventListener("timeupdate", emit);
    audio.addEventListener("loadedmetadata", emit);
    audio.addEventListener("playing", function () { setState("playing"); });
    audio.addEventListener("waiting", function () { if (state === "playing") setState("loading"); });
    audio.addEventListener("pause", function () { if (state === "playing" || state === "loading") setState("paused"); });
    audio.addEventListener("ended", function () { setState("ended"); emit(); });
    audio.addEventListener("error", function () { setState("error"); });

    return {
      kind: "mp3",
      supported: true,
      bind: function (callbacks) { cb = callbacks; },
      load: function (src) { audio.src = src; audio.playbackRate = rate; setState("idle"); emit(); },
      play: function () {
        setState("loading");
        audio.playbackRate = rate;
        var p = audio.play();
        if (p && p.catch) p.catch(function () { setState("error"); });
      },
      pause: function () { audio.pause(); },
      restart: function () { audio.currentTime = 0; this.play(); },
      seek: function (f) { if (audio.duration) audio.currentTime = f * audio.duration; emit(); },
      setRate: function (r) { rate = r; audio.playbackRate = r; emit(); },
      stop: function () { audio.pause(); try { audio.currentTime = 0; } catch (e) {} setState("idle"); emit(); },
      get state() { return state; }
    };
  }

  /* ---------------- 가이드 컨트롤러: 한 번에 하나만 재생 ---------------- */
  function AudioGuide(stops, onUpdate) {
    this.stops = stops;
    this.onUpdate = onUpdate;
    this.tts = createTtsEngine();
    this.mp3 = createMp3Engine();
    this.currentId = null;
    this.engine = null;
    this.rate = 1;
  }

  AudioGuide.prototype.textOf = function (stop) {
    return stop.script.map(function (p) { return p.replace(/^\[[^\]]+\]\s*/, ""); }).join(" ");
  };
  AudioGuide.prototype.find = function (id) {
    return this.stops.filter(function (s) { return s.id === id; })[0];
  };
  AudioGuide.prototype.canPlay = function (stop) {
    return this.usesMp3(stop) || this.tts.supported;
  };
  AudioGuide.prototype.estimate = function (stop) {
    if (stop.audio && stop.duration && !stop._mp3Failed) return stop.duration;
    return estimateSeconds(this.textOf(stop));
  };
  AudioGuide.prototype.usesMp3 = function (stop) { return !!stop.audio && !stop._mp3Failed; };

  AudioGuide.prototype._activate = function (id) {
    if (this.currentId === id) return;
    var self = this;
    if (this.engine) this.engine.stop();
    if (this.currentId !== null) this.onUpdate(this.currentId, { state: "idle", fraction: 0, elapsed: 0, total: this.estimate(this.find(this.currentId)) / this.rate });
    var stop = this.find(id);
    this.currentId = id;
    this.engine = this.usesMp3(stop) ? this.mp3 : this.tts;
    var last = { state: "idle", fraction: 0, elapsed: 0, total: 0 };
    this.engine.bind({
      onState: function (s) {
        if (self.currentId !== id) return;
        // MP3를 못 불러오면(오프라인 등) 다음 재생부터 TTS로 읽는다
        if (s === "error" && self.engine.kind === "mp3" && self.tts.supported) {
          stop._mp3Failed = true;
          self.engine.stop();
          self.currentId = null; self.engine = null;
          self._activate(id);
          last.state = "error"; self.onUpdate(id, last);
          return;
        }
        last.state = s; self.onUpdate(id, last);
      },
      onProgress: function (p) { if (self.currentId !== id) return; last.fraction = p.fraction; last.elapsed = p.elapsed; last.total = p.total; self.onUpdate(id, last); }
    });
    this.engine.setRate(this.rate);
    this.engine.load(this.usesMp3(stop) ? stop.audio : this.textOf(stop));
    if ("mediaSession" in navigator && window.MediaMetadata) {
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: stop.id + ". " + stop.ko, artist: "세비야 오디오 가이드", album: stop.es,
          artwork: [{ src: stop.img, sizes: "960x600", type: "image/jpeg" }]
        });
      } catch (e) {}
    }
  };

  AudioGuide.prototype.toggle = function (id) {
    if (this.currentId === id && this.engine && (this.engine.state === "playing" || this.engine.state === "loading")) {
      this.engine.pause();
      return;
    }
    this._activate(id);
    this.engine.play();
  };
  AudioGuide.prototype.restart = function (id) { this._activate(id); this.engine.restart(); };
  AudioGuide.prototype.seek = function (id, f) {
    var wasOther = this.currentId !== id;
    this._activate(id);
    this.engine.seek(f);
    if (wasOther) this.engine.play();
  };
  AudioGuide.prototype.pauseAll = function () { if (this.engine) this.engine.pause(); };
  AudioGuide.prototype.setRate = function (r) { this.rate = r; if (this.engine) this.engine.setRate(r); };

  window.AudioGuide = AudioGuide;
})();
