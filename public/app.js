(function () {
  'use strict';

  // ------------------------------------------------------------------
  // DOM refs
  // ------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);

  const joinScreen = $('joinScreen');
  const chatScreen = $('chatScreen');
  const roomInput = $('roomInput');
  const nickInput = $('nickInput');
  const langSelect = $('langSelect');
  const joinBtn = $('joinBtn');
  const joinError = $('joinError');
  const chromeBanner = $('chromeBanner');
  const roomLabel = $('roomLabel');
  const onlineCount = $('onlineCount');
  const messagesEl = $('messages');
  const messageInput = $('messageInput');
  const sendBtn = $('sendBtn');
  const imgBtn = $('imgBtn');
  const camBtn = $('camBtn');
  const imgFile = $('imgFile');
  const camFile = $('camFile');
  const shareBtn = $('shareBtn');
  const shareStage = $('shareStage');
  const shareVideo = $('shareVideo');
  const shareLabel = $('shareLabel');
  const shareStopBtn = $('shareStopBtn');
  const shareRetryBtn = $('shareRetryBtn');
  const shareUnmuteBtn = $('shareUnmuteBtn');
  const shareCanvas = $('shareCanvas');
  const shareImg = new Image();
  const membersList = $('membersList');
  const membersPanel = $('membersPanel');
  const pttBtn = $('pttBtn');
  const pttLabel = $('pttLabel');
  const soundToggle = $('soundToggle');
  const ttsAudio = $('ttsAudio');
  const callBtn = $('callBtn');
  const callStatus = $('callStatus');
  const incomingOverlay = $('incoming');
  const incomingText = $('incomingText');
  const acceptCall = $('acceptCall');
  const declineCall = $('declineCall');
  const remoteAudio = $('remoteAudio');

  // ------------------------------------------------------------------
  // State
  // ------------------------------------------------------------------
  const state = {
    socket: null,
    room: null,
    nick: null,
    speakingLang: 'th',   // th | vi
    soundOn: true,
    joined: false,
    pttActive: false,
    pttPointer: false,    // pointer is down on the PTT button
    lastPointerTs: 0,     // used to suppress the synthetic click event
    recognition: null,
    recognitionActive: false,
    online: 1,
    lastTranscript: '',
    // WebRTC voice call state
    call: 'idle',         // idle | calling | ringing | active
    pc: null,
    localStream: null,
    pendingOffer: null,
    callRecognition: null,
    callRecogActive: false,
    callSendBusy: false,
    ringTimer: null,
    // Screen share state
    shareActive: false,
    shareStream: null,
    sharePc: null,
    sharePeerActive: false,
    sharePendingIce: [],
    // Frame-relay mode (reliable fallback)
    frameMode: false,
    framePeerActive: false,
    frameTimer: null,
    frameSending: false,
    frameCanvas: null,
    frameVideo: null,
    // Pending ICE for the voice call (queued until remoteDescription exists)
    callPendingIce: [],
    // Typing indicator state
    typingUsers: {},
  };

  // ------------------------------------------------------------------
  // localStorage persistence
  // ------------------------------------------------------------------
  const LS_ROOM = 'webchat_room';
  const LS_NICK = 'webchat_nick';
  const LS_LANG = 'webchat_lang';

  function loadPersisted() {
    const savedRoom = localStorage.getItem(LS_ROOM);
    const savedNick = localStorage.getItem(LS_NICK);
    const savedLang = localStorage.getItem(LS_LANG);
    if (savedRoom) roomInput.value = savedRoom;
    if (savedNick) nickInput.value = savedNick;
    if (savedLang === 'th' || savedLang === 'vi') {
      langSelect.value = savedLang;
      state.speakingLang = savedLang;
    }
  }

  function persist() {
    try {
      if (state.room) localStorage.setItem(LS_ROOM, state.room);
      if (state.nick) localStorage.setItem(LS_NICK, state.nick);
      localStorage.setItem(LS_LANG, state.speakingLang);
    } catch (e) {
      /* storage unavailable — ignore */
    }
  }

  // ------------------------------------------------------------------
  // Speech recognition setup
  // ------------------------------------------------------------------
  const hasSpeechRecognition = 'webkitSpeechRecognition' in window;
  if (!hasSpeechRecognition) {
    chromeBanner.classList.remove('hidden');
    pttBtn.disabled = true;
    pttBtn.style.opacity = '0.5';
  }

  function initRecognition() {
    if (!hasSpeechRecognition || state.recognition) return;
    const SR = window.webkitSpeechRecognition;
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onstart = function () {
      state.recognitionActive = true;
      setPttVisual(true);
    };

    rec.onresult = function (event) {
      let interim = '';
      let final = '';
      for (let i = 0; i < event.results.length; i++) {
        const res = event.results[i];
        const transcript = res[0].transcript;
        if (res.isFinal) {
          final += transcript;
        } else {
          interim += transcript;
        }
      }
      if (final) state.lastTranscript = final;
      pttLabel.textContent = final || interim || 'ฟังอยู่... / Đang nghe...';
    };

    rec.onerror = function (event) {
      console.warn('[stt] error:', event.error);
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        pttLabel.textContent = 'ไม่อนุญาตไมโครโฟน / Không cho phép mic';
      }
      stopRecognition();
    };

    rec.onend = function () {
      state.recognitionActive = false;
      setPttVisual(false);
      // If we stopped because of a PTT release, finalize the transcript.
      if (!state.pttActive) {
        handleVoiceResult();
      }
    };

    state.recognition = rec;
  }

  function startRecognition() {
    if (!state.recognition) return;
    if (state.recognitionActive) return;
    state.lastTranscript = '';
    pttLabel.textContent = 'ฟังอยู่... / Đang nghe...';
    try {
      state.recognition.lang = state.speakingLang === 'vi' ? 'vi-VN' : 'th-TH';
      state.recognition.start();
    } catch (e) {
      /* sometimes already started — ignore */
    }
  }

  function stopRecognition() {
    if (state.recognition && state.recognitionActive) {
      try {
        state.recognition.stop();
      } catch (e) {
        /* ignore */
      }
    }
  }

  function handleVoiceResult() {
    const text = state.lastTranscript ? state.lastTranscript.trim() : '';
    state.lastTranscript = '';
    pttLabel.textContent = 'กดค้างเพื่อพูด / Nhấn giữ để nói';
    if (!text) return;
    if (state.socket && state.room) {
      state.socket.emit('voice', { room: state.room, text: text, lang: state.speakingLang });
    }
  }

  function setPttVisual(recording) {
    pttBtn.classList.toggle('recording', recording);
    if (!recording) {
      pttLabel.textContent = 'กดค้างเพื่อพูด / Nhấn giữ để nói';
    }
  }

  function pttPress() {
    if (!hasSpeechRecognition) return;
    state.pttActive = true;
    startRecognition();
  }

  function pttRelease() {
    if (!hasSpeechRecognition) return;
    state.pttActive = false;
    stopRecognition();
  }

  // Hold-to-talk via pointer events (mouse + touch). The pointerdown/pointerup
  // pair drives start/stop; the synthetic `click` fired after pointerup is
  // ignored so it cannot toggle the session into a stuck state.
  pttBtn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    state.pttPointer = true;
    state.lastPointerTs = Date.now();
    pttPress();
  });
  pttBtn.addEventListener('pointerup', (e) => {
    e.preventDefault();
    state.pttPointer = false;
    state.lastPointerTs = Date.now();
    pttRelease();
  });
  pttBtn.addEventListener('pointercancel', () => {
    state.pttPointer = false;
    state.lastPointerTs = Date.now();
    pttRelease();
  });
  pttBtn.addEventListener('lostpointercapture', () => {
    if (state.pttPointer) {
      state.pttPointer = false;
      state.lastPointerTs = Date.now();
      pttRelease();
    }
  });
  pttBtn.addEventListener('click', (e) => {
    // Suppress the click that follows a pointer hold (within 500ms).
    if (Date.now() - state.lastPointerTs < 500) {
      e.preventDefault();
      e.stopPropagation();
    }
  });

  // ------------------------------------------------------------------
  // TTS playback (with speechSynthesis fallback)
  // ------------------------------------------------------------------
  const synth = window.speechSynthesis;

  function pickSynthVoice(synthLang) {
    if (!synth) return null;
    const voices = synth.getVoices();
    if (!voices || !voices.length) return null;
    const prefix = synthLang === 'vi' ? 'vi' : 'th';
    return (
      voices.find((v) => v.lang && v.lang.toLowerCase().startsWith(prefix + '-')) ||
      voices.find((v) => v.lang && v.lang.toLowerCase().startsWith(prefix)) ||
      null
    );
  }

  function speakWithSynthesis(text, tl) {
    if (!synth) return;
    // Cancel any pending utterance so overlapping speech doesn't queue up.
    synth.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = tl === 'vi' ? 'vi-VN' : 'th-TH';
    const voice = pickSynthVoice(tl);
    if (voice) utterance.voice = voice;
    utterance.rate = 1;
    utterance.pitch = 1;
    synth.speak(utterance);
  }

  // Google TTS caps each request at ~200 chars; split long sentences into
  // chunks and play them back-to-back so long translations are fully spoken.
  const TTS_MAX_CHARS = 190;

  function splitForTts(text) {
    const out = [];
    let rest = text;
    while (rest.length > TTS_MAX_CHARS) {
      let cut = rest.lastIndexOf(' ', TTS_MAX_CHARS);
      if (cut < 80) cut = TTS_MAX_CHARS;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) out.push(rest);
    return out;
  }

  function playTts(text, tl) {
    if (!state.soundOn) return;
    const parts = splitForTts(text);
    if (!parts.length) return;
    playTtsPart(parts, 0, tl);
  }

  function playTtsPart(parts, index, tl) {
    if (index >= parts.length) return;
    const part = parts[index];
    const q = encodeURIComponent(part);
    const url = `/tts?q=${q}&tl=${tl}`;
    const audio = ttsAudio;

    const tryNext = function (err) {
      console.warn('[tts] segment ' + index + ' failed:', err);
      if (index + 1 < parts.length) {
        playTtsPart(parts, index + 1, tl);
      } else {
        speakWithSynthesis(part, tl);
      }
    };

    audio.onerror = function () { tryNext('load error'); };
    audio.onended = function () {
      audio.onerror = null;
      audio.onended = null;
      playTtsPart(parts, index + 1, tl);
    };

    audio.src = url;
    audio.play().catch(function (err) {
      tryNext(err);
    });
  }

  // Unlock audio on first user gesture (autoplay policy).
  function unlockAudio() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      const ctx = new AudioCtx();
      ctx.resume().catch(function () {});
      // Tiny silent source lets the context run so later playback is allowed.
      const src = ctx.createOscillator();
      const gain = ctx.createGain();
      gain.gain.value = 0.0001;
      src.connect(gain).connect(ctx.destination);
      src.start();
      src.stop(ctx.currentTime + 0.05);
    }
  }

  // Populate synth voices list (some browsers load them async).
  if (synth) {
    synth.getVoices();
    synth.onvoiceschanged = function () {
      synth.getVoices();
    };
  }

  // ------------------------------------------------------------------
  // Rendering
  // ------------------------------------------------------------------
  function badgeFor(lang) {
    return lang === 'th' ? 'TH' : 'VN';
  }

  function makeMeta(text) {
    const meta = document.createElement('span');
    meta.textContent = text;
    return meta;
  }

  function renderMessage(msg, isMine) {
    const wrap = document.createElement('div');
    wrap.className = 'msg ' + (isMine ? 'me' : 'other');

    const meta = document.createElement('div');
    meta.className = 'msg-meta';
    meta.appendChild(makeMeta(msg.from));
    if (msg.ts) {
      const d = new Date(msg.ts);
      meta.appendChild(makeMeta(d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })));
    }
    if (msg.voice) {
      const v = document.createElement('span');
      v.textContent = '🎤';
      meta.appendChild(v);
    }
    wrap.appendChild(meta);

    const bubble = document.createElement('div');
    bubble.className = 'bubble';

    const orig = document.createElement('span');
    orig.className = 'bubble-orig';
    orig.textContent = msg.text;
    bubble.appendChild(orig);

    if (msg.translated) {
      const trans = document.createElement('span');
      trans.className = 'bubble-trans';
      trans.textContent = msg.translated;
      const badge = document.createElement('span');
      badge.className = 'lang-badge';
      badge.textContent = badgeFor(msg.lang);
      trans.appendChild(badge);

      // Listen button: replay the translated speech on demand.
      const listenBtn = document.createElement('button');
      listenBtn.type = 'button';
      listenBtn.className = 'listen-btn';
      listenBtn.textContent = '🔊';
      listenBtn.title = 'ฟังเสียง / Nghe';
      listenBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        playTts(msg.translated, msg.tl);
      });
      trans.appendChild(listenBtn);

      bubble.appendChild(trans);
    }

    wrap.appendChild(bubble);
    messagesEl.appendChild(wrap);
    messagesEl.scrollTop = messagesEl.scrollHeight;

    // Auto-play TTS for the translated text of any message (yours included)
    // so you can hear the translation spoken even when testing alone.
    if (state.soundOn && msg.translated) {
      playTts(msg.translated, msg.tl);
    }
  }

  function renderSystem(text) {
    const wrap = document.createElement('div');
    wrap.className = 'msg ai';
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    bubble.textContent = text;
    wrap.appendChild(bubble);
    messagesEl.appendChild(wrap);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function renderHistory(messages) {
    messagesEl.innerHTML = '';
    if (Array.isArray(messages)) {
      for (const m of messages) {
        renderMessage(m, m.from === state.nick);
      }
    }
  }

  // ------------------------------------------------------------------
  // Socket logic
  // ------------------------------------------------------------------
  function connectSocket() {
    const socket = io({ reconnectionAttempts: Infinity });
    state.socket = socket;

    socket.on('connect', function () {
      console.log('[socket] connected');
      socket.emit('join', { room: state.room, nick: state.nick });
    });

    socket.on('sys', function (payload) {
      if (payload && payload.text) renderSystem(payload.text);
    });

    socket.on('history', function (payload) {
      if (payload && payload.room === state.room) {
        renderHistory(payload.messages);
      }
    });

    socket.on('msg', function (msg) {
      if (!msg) return;
      renderMessage(msg, msg.from === state.nick);
      // Keep the online count simple: refresh from server via join broadcast.
    });

    socket.on('image', function (payload) {
      if (!payload || !payload.id) return;
      if (payload.from === state.nick) return; // already shown locally on upload
      showImage(payload.id, payload.from || '?', false);
    });

    socket.on('online', function (count) {
      if (typeof count === 'number') {
        state.online = count;
        onlineCount.textContent = '👥 ' + count + ' online';
      }
    });

    socket.on('members', function (list) {
      renderMembers(Array.isArray(list) ? list : []);
    });

    // --- Typing indicator ---
    socket.on('typing', function (payload) {
      if (!payload || !payload.from) return;
      const who = payload.from;
      if (payload.typing) {
        state.typingUsers[who] = Date.now();
      } else {
        delete state.typingUsers[who];
      }
      renderTyping();
    });

    // --- Screen share signaling ---
    socket.on('share-start', function (payload) {
      state.sharePeerActive = !!(payload && payload.from);
      if (state.sharePeerActive) setShareStatus(payload.from + ' กำลังแชร์หน้าจอ...');
    });

    socket.on('share-offer', async function (payload) {
      if (!payload || !payload.sdp) return;
      if (state.shareActive) return; // already sharing ourselves
      state.sharePeerActive = true;
      state.sharePendingIce = [];
      state.sharePc = new RTCPeerConnection(RTC_CONFIG);
      attachSharePcHandlers();
      try {
        await state.sharePc.setRemoteDescription(payload.sdp);
        const answer = await state.sharePc.createAnswer();
        await state.sharePc.setLocalDescription(answer);
        socket.emit('share-answer', { room: state.room, sdp: state.sharePc.localDescription });
        showShareStage(false);
        setShareStatus(payload.from + ' กำลังแชร์หน้าจอ...');
        flushShareIce();
      } catch (e) {
        console.error('[share] answer failed:', e);
      }
    });

    socket.on('share-answer', async function (payload) {
      if (!payload || !payload.sdp || !state.sharePc) return;
      try {
        await state.sharePc.setRemoteDescription(payload.sdp);
        flushShareIce();
      } catch (e) {
        console.error('[share] setRemoteDescription failed:', e);
      }
    });

    socket.on('share-ice', function (payload) {
      if (!payload || !payload.candidate) return;
      if (!state.sharePc) return;
      if (state.sharePc.remoteDescription) {
        state.sharePc.addIceCandidate(payload.candidate).catch(function () {});
      } else {
        // Queue until remote description is ready, otherwise the candidate is lost.
        state.sharePendingIce.push(payload.candidate);
      }
    });

    socket.on('share-stop', function () {
      stopRemoteShare();
    });

    // Sharer asked us to restart the connection (black screen recovery).
    socket.on('share-restart', function () {
      if (state.sharePeerActive || state.sharePc) {
        stopRemoteShare();
        setShareStatus('กำลังเชื่อมต่อใหม่... / Đang kết nối lại...');
      }
      if (state.shareActive) {
        renegotiateShare();
      }
    });

    // A newcomer entered the room while we are sharing: re-offer to them so
    // they can see the live stream too.
    socket.on('viewer-joined', function () {
      if (state.shareActive && state.frameMode) {
        socket.emit('frame-start', { room: state.room });
      } else if (state.shareActive) {
        renegotiateShare();
      }
    });

    // --- Frame-relay screen share (reliable through any NAT) ---
    socket.on('frame-start', function (payload) {
      state.framePeerActive = true;
      showShareStage(false);
      setShareStatus((payload && payload.from ? payload.from : '?') + ' กำลังแชร์หน้าจอ...');
      setDiag('กำลังรับภาพ...');
    });

    socket.on('frame', function (payload) {
      if (!payload || !payload.data) return;
      const img = shareImg;
      if (!img) return;
      img.onload = function () {
        const canvas = shareCanvas;
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        canvas.width = img.naturalWidth || 1280;
        canvas.height = img.naturalHeight || 720;
        ctx.drawImage(img, 0, 0);
        showShareStage(false);
      };
      img.src = 'data:image/jpeg;base64,' + payload.data;
    });

    socket.on('frame-stop', function () {
      state.framePeerActive = false;
      setShareStatus('การแชร์จบแล้ว / Đã dừng chia sẻ');
      setDiag('');
    });

    // --- WebRTC call signaling ---
    socket.on('call-offer', function (payload) {
      if (!payload || !payload.sdp) return;
      if (state.call !== 'idle') {
        // Already in another call — politely decline.
        socket.emit('call-decline', { room: state.room });
        return;
      }
      state.call = 'ringing';
      state.pendingOffer = payload.sdp;
      state.pc = new RTCPeerConnection(RTC_CONFIG);
      attachPcHandlers();
      incomingText.textContent = payload.from + ' กำลังโทรหา... / đang gọi...';
      incomingOverlay.classList.remove('hidden');
      setCallUi();
      ringTone();
    });

    socket.on('call-answer', function (payload) {
      if (state.call !== 'calling' || !payload || !payload.sdp) return;
      if (!state.pc) return;
      state.pc.setRemoteDescription(payload.sdp)
        .then(function () {
          flushCallIce();
          enterActiveCall();
        })
        .catch(function (err) {
          console.error('[call] setRemoteDescription failed:', err);
          cleanupCall();
        });
    });

    socket.on('ice', function (payload) {
      if (!payload || !payload.candidate || !state.pc) return;
      if (state.pc.remoteDescription) {
        state.pc.addIceCandidate(payload.candidate).catch(function (err) {
          console.warn('[call] addIceCandidate:', err);
        });
      } else {
        state.callPendingIce.push(payload.candidate);
      }
    });

    socket.on('call-end', function () {
      if (state.call === 'active' || state.call === 'ringing' || state.call === 'calling') {
        cleanupCall();
        setCallStatusText('สายถูกวาง / Cuộc gọi kết thúc');
        setTimeout(function () {
          setCallStatusText('');
        }, 2000);
      }
    });

    socket.on('call-decline', function () {
      if (state.call === 'calling') {
        cleanupCall();
        setCallStatusText('ไม่รับสาย / Không trả lời');
        setTimeout(function () {
          setCallStatusText('');
        }, 2000);
      }
    });
  }

  // ------------------------------------------------------------------
  // Join flow
  // ------------------------------------------------------------------
  function join() {
    const room = roomInput.value.trim();
    const nick = nickInput.value.trim();
    if (!room) {
      showJoinError('กรุณากรอกรหัสห้อง / Vui lòng nhập mã phòng');
      return;
    }
    if (!nick) {
      showJoinError('กรุณากรอกชื่อ / Vui lòng nhập tên');
      return;
    }

    state.room = room;
    state.nick = nick;
    state.speakingLang = langSelect.value;
    persist();

    joinScreen.classList.add('hidden');
    chatScreen.classList.remove('hidden');
    roomLabel.textContent = 'ห้อง ' + room;
    onlineCount.textContent = '👥 1 online';

    if (!state.socket) connectSocket();
    else state.socket.emit('join', { room, nick });

    unlockAudio();
    messageInput.focus();
    initRecognition();
    setCallUi();
  }

  function showJoinError(text) {
    joinError.textContent = text;
    joinError.classList.remove('hidden');
    setTimeout(function () {
      joinError.classList.add('hidden');
    }, 4000);
  }

  joinBtn.addEventListener('click', join);
  nickInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') join();
  });

  // ------------------------------------------------------------------
  // Send text
  // ------------------------------------------------------------------
  function sendText() {
    const text = messageInput.value.trim();
    if (!text) return;
    if (!state.socket || !state.room) return;
    state.socket.emit('msg', { room: state.room, from: state.nick, text: text, lang: state.speakingLang });
    messageInput.value = '';
    messageInput.focus();
  }

  sendBtn.addEventListener('click', sendText);
  messageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendText();
  });

  // ------------------------------------------------------------------
  // Send image (file picker or camera capture)
  // ------------------------------------------------------------------
  function showImage(id, from, isMine) {
    const wrap = document.createElement('div');
    wrap.className = 'msg ' + (isMine ? 'me' : 'other');
    if (from) {
      const meta = document.createElement('div');
      meta.className = 'msg-meta';
      meta.textContent = from;
      wrap.appendChild(meta);
    }
    const bubble = document.createElement('div');
    bubble.className = 'bubble bubble-img';
    const img = document.createElement('img');
    img.src = '/image/' + encodeURIComponent(id);
    img.alt = 'image';
    img.loading = 'lazy';
    bubble.appendChild(img);
    wrap.appendChild(bubble);
    messagesEl.appendChild(wrap);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function uploadImage(file) {
    if (!file || !state.socket || !state.room) return;
    if (!/^image\//.test(file.type)) return;
    fetch('/image', {
      method: 'POST',
      headers: { 'Content-Type': file.type },
      body: file,
    })
      .then(function (r) {
        if (!r.ok) throw new Error('upload failed ' + r.status);
        return r.json();
      })
      .then(function (data) {
        if (data && data.id) {
          state.socket.emit('image', { room: state.room, id: data.id });
          showImage(data.id, state.nick, true);
        }
      })
      .catch(function (err) {
        console.warn('[image] upload failed:', err);
      });
  }

  imgBtn.addEventListener('click', () => imgFile.click());
  camBtn.addEventListener('click', () => camFile.click());
  imgFile.addEventListener('change', () => {
    if (imgFile.files && imgFile.files[0]) uploadImage(imgFile.files[0]);
    imgFile.value = '';
  });
  camFile.addEventListener('change', () => {
    if (camFile.files && camFile.files[0]) uploadImage(camFile.files[0]);
    camFile.value = '';
  });

  // ------------------------------------------------------------------
  // Sound toggle
  // ------------------------------------------------------------------
  soundToggle.addEventListener('click', function () {
    state.soundOn = !state.soundOn;
    soundToggle.textContent = state.soundOn ? '🔊' : '🔇';
    soundToggle.classList.toggle('muted', !state.soundOn);
    if (!state.soundOn && ttsAudio) {
      ttsAudio.pause();
      ttsAudio.currentTime = 0;
    }
    if (!state.soundOn && synth) {
      synth.cancel();
    }
  });

  // ------------------------------------------------------------------
  // Language select -> speech recognition language
  // ------------------------------------------------------------------
  langSelect.addEventListener('change', function () {
    state.speakingLang = langSelect.value;
    persist();
    if (state.recognition) {
      state.recognition.lang = state.speakingLang === 'vi' ? 'vi-VN' : 'th-TH';
    }
  });

  // ------------------------------------------------------------------
  // Voice call (WebRTC) with hands-free live translation
  // ------------------------------------------------------------------
  // STUN alone cannot traverse strict/symmetric NAT (common across countries
  // and carriers). A public TURN relay is required as a fallback so peers can
  // always connect. This one is a free public test server.
  const RTC_CONFIG = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun.relay.metered.ca:80' },
      {
        urls: 'turn:openrelay.metered.ca:80',
        username: 'openrelayproject',
        credential: 'openrelayproject',
      },
      {
        urls: 'turn:openrelay.metered.ca:443',
        username: 'openrelayproject',
        credential: 'openrelayproject',
      },
      {
        urls: 'turn:openrelay.metered.ca:443?transport=tcp',
        username: 'openrelayproject',
        credential: 'openrelayproject',
      },
    ],
    iceCandidatePoolSize: 4,
  };

  function flushShareIce() {
    if (!state.sharePc || !state.sharePc.remoteDescription) return;
    const pending = state.sharePendingIce || [];
    state.sharePendingIce = [];
    for (const c of pending) {
      state.sharePc.addIceCandidate(c).catch(function () {});
    }
  }

  function flushCallIce() {
    if (!state.pc || !state.pc.remoteDescription) return;
    const pending = state.callPendingIce || [];
    state.callPendingIce = [];
    for (const c of pending) {
      state.pc.addIceCandidate(c).catch(function () {});
    }
  }

  function setCallUi() {
    const inCall = state.call === 'calling' || state.call === 'ringing' || state.call === 'active';
    callBtn.classList.toggle('in-call', state.call === 'active');
    callBtn.textContent = state.call === 'active' ? '📵' : '📞';
    pttBtn.disabled = inCall;
    if (inCall) {
      pttBtn.style.opacity = '0.4';
    } else {
      pttBtn.style.opacity = hasSpeechRecognition ? '' : '0.5';
    }
  }

  function setCallStatusText(text, activeClass) {
    callStatus.textContent = text || '';
    callStatus.classList.toggle('active', !!activeClass);
  }

  function ringTone() {
    if (!state.soundOn) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      let count = 0;
      const beep = () => {
        if (count >= 3) {
          ctx.close().catch(function () {});
          return;
        }
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = 880;
        osc.type = 'sine';
        gain.gain.setValueAtTime(0.0001, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.35);
        osc.connect(gain).connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.4);
        count++;
        state.ringTimer = setTimeout(beep, 450);
      };
      beep();
    } catch (e) {
      /* audio unavailable — ignore */
    }
  }

  function stopRingTone() {
    if (state.ringTimer) {
      clearTimeout(state.ringTimer);
      state.ringTimer = null;
    }
  }

  function attachPcHandlers() {
    if (!state.pc) return;
    state.pc.onicecandidate = (e) => {
      if (e.candidate && state.socket && state.room) {
        state.socket.emit('ice', { room: state.room, candidate: e.candidate });
      }
    };
    state.pc.ontrack = (e) => {
      if (e.streams && e.streams[0]) {
        remoteAudio.srcObject = e.streams[0];
        remoteAudio.play().catch(function (err) {
          console.warn('[call] remoteAudio.play failed:', err);
        });
      }
    };
  }

  function startCallStt() {
    if (!hasSpeechRecognition || state.callRecognition) return;
    const SR = window.webkitSpeechRecognition;
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.lang = state.speakingLang === 'vi' ? 'vi-VN' : 'th-TH';

    rec.onresult = function (event) {
      let final = '';
      for (let i = 0; i < event.results.length; i++) {
        const res = event.results[i];
        if (res.isFinal) final += res[0].transcript;
      }
      const text = final.trim();
      if (!text) return;
      if (state.callSendBusy || !state.socket || !state.room) return;
      state.callSendBusy = true;
      state.socket.emit('voice', { room: state.room, text: text, lang: state.speakingLang });
      // Release the send guard after the round-trip window.
      setTimeout(function () {
        state.callSendBusy = false;
      }, 400);
    };

    rec.onerror = function (event) {
      console.warn('[call-stt] error:', event.error);
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        stopCallStt();
      }
    };

    rec.onend = function () {
      state.callRecogActive = false;
      // Keep listening for the entire call.
      if (state.call === 'active' && state.callRecognition) {
        try {
          rec.start();
          state.callRecogActive = true;
        } catch (e) {
          /* ignore */
        }
      }
    };

    state.callRecognition = rec;
    try {
      rec.start();
      state.callRecogActive = true;
    } catch (e) {
      /* ignore */
    }
  }

  function stopCallStt() {
    if (state.callRecognition) {
      try {
        state.callRecognition.stop();
      } catch (e) {
        /* ignore */
      }
      state.callRecognition = null;
    }
    state.callRecogActive = false;
    state.callSendBusy = false;
  }

  function enterActiveCall() {
    state.call = 'active';
    setCallStatusText('กำลังสนทนา... / Đang nói chuyện...', true);
    setCallUi();
    startCallStt();
  }

  function cleanupCall() {
    stopCallStt();
    stopRingTone();
    if (state.localStream) {
      state.localStream.getTracks().forEach((t) => t.stop());
    }
    if (state.pc) {
      try {
        state.pc.close();
      } catch (e) {
        /* ignore */
      }
    }
    state.pc = null;
    state.localStream = null;
    state.call = 'idle';
    remoteAudio.srcObject = null;
    incomingOverlay.classList.add('hidden');
    setCallStatusText('');
    setCallUi();
  }

  async function startCall() {
    if (state.call !== 'idle') return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setCallStatusText('ไมค์ไม่พร้อมใช้งาน / Mic không khả dụng');
      return;
    }
    try {
      state.localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      console.warn('[call] getUserMedia failed:', e);
      setCallStatusText('ไม่อนุญาตไมค์ / Không cho phép mic');
      return;
    }
    state.pc = new RTCPeerConnection(RTC_CONFIG);
    state.localStream.getTracks().forEach((t) => state.pc.addTrack(t, state.localStream));
    attachPcHandlers();
    state.call = 'calling';
    setCallStatusText('กำลังโทร... / Đang gọi...');
    setCallUi();
    try {
      const offer = await state.pc.createOffer();
      await state.pc.setLocalDescription(offer);
      state.socket.emit('call-offer', { room: state.room, sdp: state.pc.localDescription });
    } catch (e) {
      console.error('[call] createOffer failed:', e);
      cleanupCall();
    }
  }

  async function acceptIncomingCall() {
    if (state.call !== 'ringing') return;
    incomingOverlay.classList.add('hidden');
    stopRingTone();
    if (!state.pc) {
      // No pending pc — nothing to accept.
      cleanupCall();
      return;
    }
    try {
      state.localStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      console.warn('[call] getUserMedia failed:', e);
      cleanupCall();
      setCallStatusText('ไม่อนุญาตไมค์ / Không cho phép mic');
      return;
    }
    state.localStream.getTracks().forEach((t) => state.pc.addTrack(t, state.localStream));
    attachPcHandlers();
    try {
      await state.pc.setRemoteDescription(state.pendingOffer);
      const answer = await state.pc.createAnswer();
      await state.pc.setLocalDescription(answer);
      state.socket.emit('call-answer', { room: state.room, sdp: state.pc.localDescription });
      enterActiveCall();
    } catch (e) {
      console.error('[call] answer failed:', e);
      cleanupCall();
    }
  }

  function endCallLocal() {
    if (state.socket && state.room) {
      state.socket.emit('call-end', { room: state.room });
    }
    cleanupCall();
  }

  callBtn.addEventListener('click', () => {
    if (state.call === 'idle') {
      if (state.socket && state.room) startCall();
    } else if (state.call === 'active') {
      endCallLocal();
    }
  });

  acceptCall.addEventListener('click', acceptIncomingCall);
  declineCall.addEventListener('click', () => {
    if (state.socket && state.room) {
      state.socket.emit('call-decline', { room: state.room });
    }
    stopRingTone();
    cleanupCall();
  });

  // Socket call events are registered in connectSocket().

  // ------------------------------------------------------------------
  // Members list
  // ------------------------------------------------------------------
  function renderMembers(list) {
    if (!membersList) return;
    membersList.innerHTML = '';
    for (const m of list) {
      const li = document.createElement('li');
      li.className = 'member' + (m.nick === state.nick ? ' me' : '');
      const dot = document.createElement('span');
      dot.className = 'member-dot';
      const name = document.createElement('span');
      name.textContent = m.nick;
      li.appendChild(dot);
      li.appendChild(name);
      membersList.appendChild(li);
    }
    onlineCount.textContent = '👥 ' + list.length + ' online';
  }

  // ------------------------------------------------------------------
  // Typing indicator
  // ------------------------------------------------------------------
  function renderTyping() {
    const now = Date.now();
    for (const who of Object.keys(state.typingUsers)) {
      if (now - state.typingUsers[who] > 4000) delete state.typingUsers[who];
    }
    const names = Object.keys(state.typingUsers);
    let el = document.getElementById('typingBar');
    if (!names.length) {
      if (el) el.remove();
      return;
    }
    if (!el) {
      el = document.createElement('div');
      el.id = 'typingBar';
      el.className = 'typing-bar';
      messagesEl.parentElement.insertBefore(el, messagesEl.nextSibling);
    }
    el.textContent = names.join(', ') + ' กำลังพิมพ์...';
  }

  // Send typing state (throttled by the caller via lastTypingSent).
  let lastTypingSent = 0;
  function emitTyping() {
    if (!state.socket || !state.room) return;
    const now = Date.now();
    if (now - lastTypingSent < 1200) return;
    lastTypingSent = now;
    state.socket.emit('typing', { room: state.room, typing: true });
    clearTimeout(state.typingStopTimer);
    state.typingStopTimer = setTimeout(function () {
      if (state.socket && state.room) {
        state.socket.emit('typing', { room: state.room, typing: false });
      }
      lastTypingSent = 0;
    }, 1500);
  }

  // Refresh the typing bar so stale names disappear.
  setInterval(renderTyping, 1500);

  // ------------------------------------------------------------------
  // Screen share (60fps, high quality, WITH system/tab audio)
  // ------------------------------------------------------------------
  function setShareStatus(text) {
    if (shareLabel) shareLabel.textContent = text || '';
  }

  function setDiag(text) {
    let el = document.getElementById('shareDiag');
    if (!el && shareStage) {
      el = document.createElement('div');
      el.id = 'shareDiag';
      el.className = 'share-diag';
      shareStage.appendChild(el);
    }
    if (el) el.textContent = text || '';
  }

  function showShareStage(isLocal) {
    if (!shareStage) return;
    shareStage.classList.remove('hidden');
    if (isLocal) setShareStatus('🖥️ กำลังแชร์หน้าจอ / Đang chia sẻ');
  }

  function attachSharePcHandlers() {
    if (!state.sharePc) return;
    state.sharePc.onicecandidate = (e) => {
      if (e.candidate && state.socket) {
        state.socket.emit('share-ice', { room: state.room, candidate: e.candidate });
      }
    };
    state.sharePc.ontrack = (e) => {
      if (!shareVideo) return;
      // Some browsers do not attach a stream to the track event; fall back to
      // building one from the received track so the video is never empty.
      if (e.streams && e.streams[0]) {
        shareVideo.srcObject = e.streams[0];
      } else if (e.track) {
        let s = shareVideo.srcObject;
        if (!s) {
          s = new MediaStream();
          shareVideo.srcObject = s;
        }
        s.addTrack(e.track);
      }
      showShareStage(false);
      // Keep the video muted so autoplay is ALWAYS allowed (a video with audio
      // that is blocked stays a black frame). Sound is offered via the 🔊 button.
      shareVideo.muted = true;
      shareVideo.play().then(function () {
        if (shareUnmuteBtn) {
          shareUnmuteBtn.classList.remove('hidden');
          shareUnmuteBtn.onclick = function () {
            shareVideo.muted = false;
            shareVideo.play().catch(function () {});
            shareUnmuteBtn.classList.add('hidden');
          };
        }
      }).catch(function (err) {
        console.warn('[share] video play blocked:', err);
        setDiag('วิดีโอถูกบล็อก — กดที่จอเพื่อเล่น');
      });
    };

    state.sharePc.oniceconnectionstatechange = () => {
      if (!state.sharePc) return;
      const st = state.sharePc.iceConnectionState;
      setDiag('การเชื่อมต่อ: ' + st);
      if (st === 'failed') {
        setDiag('เชื่อมต่อไม่ติด (failed) — กด 🔄 ลองใหม่');
      }
    };
    state.sharePc.onconnectionstatechange = () => {
      if (state.sharePc && ['failed', 'closed', 'disconnected'].includes(state.sharePc.connectionState)) {
        if (!state.shareActive) stopRemoteShare();
      }
    };
  }

  async function startScreenShare() {
    if (state.shareActive) return;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      alert('เบราว์เซอร์นี้ไม่รองรับแชร์หน้าจอ / Browser does not support screen sharing');
      return;
    }
    try {
      // 60fps + high quality; include tab/system audio where the browser allows.
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: { ideal: 60, max: 60 },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
        systemAudio: 'include',
      });
      state.shareStream = stream;
      state.shareActive = true;
      shareBtn.classList.add('in-call');

      // Local preview.
      if (shareVideo) {
        shareVideo.srcObject = stream;
        shareVideo.muted = true;
        showShareStage(true);
        shareVideo.play().catch(function () {});
      }

      // If the user stops sharing via the browser bar, clean up.
      stream.getVideoTracks()[0].onended = () => stopScreenShare();

      // Primary path: frame relay (always connects through any NAT).
      const videoEl = document.createElement('video');
      videoEl.muted = true;
      videoEl.playsInline = true;
      videoEl.srcObject = stream;
      await videoEl.play().catch(function () {});
      const track = stream.getVideoTracks()[0];
      const settings = track.getSettings ? track.getSettings() : {};
      const canvas = document.createElement('canvas');
      canvas.width = settings.width || 1280;
      canvas.height = settings.height || 720;
      state.frameCanvas = canvas;
      state.frameVideo = videoEl;
      state.frameMode = true;

      if (state.socket && state.room) {
        state.socket.emit('frame-start', { room: state.room });
      }
      if (shareCanvas) {
        shareCanvas.classList.remove('hidden');
        if (shareVideo) shareVideo.classList.add('hidden');
      }
      startFrameLoop();
      setShareStatus('🖥️ กำลังแชร์หน้าจอ / Đang chia sẻ');
      setDiag('กำลังส่งภาพ...');
    } catch (e) {
      if (e && e.name !== 'NotAllowedError') {
        console.warn('[share] start failed:', e);
      }
      state.shareActive = false;
      shareBtn.classList.remove('in-call');
    }
  }

  // Capture the shared screen as JPEG frames and stream them over the socket.
  function startFrameLoop() {
    stopFrameLoop();
    state.frameTimer = setInterval(function () {
      if (!state.frameMode || state.frameSending) return;
      const v = state.frameVideo;
      const c = state.frameCanvas;
      if (!v || !c || v.readyState < 2) return;
      const ctx = c.getContext('2d');
      // Downscale for bandwidth: cap width at 1280.
      const scale = Math.min(1, 1280 / (c.width || 1280));
      const w = Math.round((c.width || 1280) * scale);
      const h = Math.round((c.height || 720) * scale);
      if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
      ctx.drawImage(v, 0, 0, w, h);
      const data = c.toDataURL('image/jpeg', 0.55).split(',')[1];
      if (data && state.socket) {
        state.frameSending = true;
        state.socket.emit('frame', { room: state.room, data: data }, function () {
          state.frameSending = false;
        });
        // Safety: never stay stuck if an ack is lost.
        setTimeout(function () { state.frameSending = false; }, 300);
      }
    }, 120);
  }

  function stopFrameLoop() {
    if (state.frameTimer) {
      clearInterval(state.frameTimer);
      state.frameTimer = null;
    }
    state.frameSending = false;
  }

  // (Re)create the peer connection and send a fresh offer to viewers.
  async function buildShareOffer() {
    if (!state.shareActive || !state.shareStream) return;
    if (state.sharePc) {
      try { state.sharePc.close(); } catch (e) {}
    }
    state.sharePendingIce = [];
    state.sharePc = new RTCPeerConnection(RTC_CONFIG);
    attachSharePcHandlers();
    state.shareStream.getTracks().forEach((t) => state.sharePc.addTrack(t, state.shareStream));
    const offer = await state.sharePc.createOffer();
    await state.sharePc.setLocalDescription(offer);
    if (state.socket && state.room) {
      state.socket.emit('share-offer', { room: state.room, sdp: state.sharePc.localDescription });
    }
  }

  function renegotiateShare() {
    buildShareOffer().catch(function (e) {
      console.warn('[share] renegotiate failed:', e);
    });
  }

  function stopScreenShare() {
    stopFrameLoop();
    state.frameMode = false;
    if (state.frameVideo) {
      state.frameVideo.srcObject = null;
      state.frameVideo = null;
    }
    if (state.shareStream) {
      state.shareStream.getTracks().forEach((t) => t.stop());
    }
    state.shareStream = null;
    state.shareActive = false;
    shareBtn.classList.remove('in-call');
    if (state.sharePc) {
      try { state.sharePc.close(); } catch (e) {}
      state.sharePc = null;
    }
    if (state.socket && state.room) {
      state.socket.emit('frame-stop', { room: state.room });
      state.socket.emit('share-stop', { room: state.room });
    }
    if (shareStage) shareStage.classList.add('hidden');
    if (shareVideo) shareVideo.srcObject = null;
    if (shareCanvas) shareCanvas.classList.add('hidden');
    setDiag('');
  }

  function stopRemoteShare() {
    state.sharePeerActive = false;
    state.framePeerActive = false;
    if (state.sharePc && !state.shareActive) {
      try { state.sharePc.close(); } catch (e) {}
      state.sharePc = null;
    }
    if (!state.shareActive) {
      if (shareStage) shareStage.classList.add('hidden');
      if (shareVideo) shareVideo.srcObject = null;
      if (shareCanvas) shareCanvas.classList.add('hidden');
    }
  }

  if (shareBtn) {
    shareBtn.addEventListener('click', function () {
      if (state.shareActive) stopScreenShare();
      else startScreenShare();
    });
  }
  if (shareStopBtn) {
    shareStopBtn.addEventListener('click', function () {
      if (state.shareActive) stopScreenShare();
      else stopRemoteShare();
    });
  }
  if (shareRetryBtn) {
    shareRetryBtn.addEventListener('click', function () {
      if (state.shareActive) {
        // Re-offer to viewers with a fresh connection.
        if (state.socket && state.room) {
          state.socket.emit('share-restart-request', { room: state.room });
        }
        renegotiateShare();
        setShareStatus('🖥️ กำลังเชื่อมต่อใหม่ / Đang kết nối lại');
      } else {
        stopRemoteShare();
        setShareStatus('รอผู้แชร์ส่งใหม่... / Chờ người chia sẻ...');
        if (state.socket && state.room) {
          state.socket.emit('share-restart-request', { room: state.room });
        }
      }
    });
  }

  // ------------------------------------------------------------------
  // Paste images (Ctrl+V) into the chat
  // ------------------------------------------------------------------
  document.addEventListener('paste', function (e) {
    if (!state.room) return;
    const items = (e.clipboardData && e.clipboardData.items) || [];
    for (const item of items) {
      if (item.type && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          uploadImage(file);
          return;
        }
      }
    }
  });

  // Emit typing while the user writes.
  messageInput.addEventListener('input', emitTyping);

  // ------------------------------------------------------------------
  // Init
  // ------------------------------------------------------------------
  loadPersisted();
})();
