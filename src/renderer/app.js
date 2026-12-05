/* app.js — Recortador de escenas
   Carga varios vídeos, encuentra en cuáles tramos sale el personaje principal
   (reconociendo su cara), tira lo demás (público, planos de relleno), aplica a
   cada vídeo un zoom justo para tapar logos y rótulos, y lo une todo en un solo
   vídeo 1080p sin sonido. Dos pasadas: 1) análisis, 2) montaje. */
(function () {
  'use strict';
  var L = window.LogicaEscenas;
  var $ = function (id) { return document.getElementById(id); };

  var SALIDA_W = 1920, SALIDA_H = 1080, FPS = 30;
  if (window.ESCENAS_SALIDA) { SALIDA_W = window.ESCENAS_SALIDA[0]; SALIDA_H = window.ESCENAS_SALIDA[1]; }   // solo pruebas

  /* ================= utilidades ================= */
  function esperar(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  /* ================ ANTI-SIEGO: cuando la pestaña se minimiza, Chrome frena los
     temporizadores y hasta duerme los temporizadores (hasta 1 vez por minuto). Un
     reloj de audio silencioso MANTIENE la pestaña viva aunque la minimices u
     ocultes: Chrome no frena una pestaña que está "sonando". Es truco conocido y
     seguro: el audio es inaudible (ganancia 0) y lo liberamos al terminar. */
  var relojAudio = null;
  function arrancarRelojAudio() {
    try {
      var A = window.AudioContext || window.webkitAudioContext; if (!A) return;
      var ctx = new A(); var osc = ctx.createOscillator(); var g = ctx.createGain();
      g.gain.value = 0; osc.connect(g); g.connect(ctx.destination); osc.start();
      relojAudio = { ctx: ctx, osc: osc };
    } catch (e) { relojAudio = null; }
  }
  function pararRelojAudio() {
    if (!relojAudio) return;
    try { relojAudio.osc.stop(); } catch (e) {}
    try { relojAudio.ctx.close(); } catch (e) {}
    relojAudio = null;
  }
  /* ceder el turno sin temporizador: Chrome frena los temporizadores en segundo plano */
  var canalCeder = new MessageChannel(), colaCeder = [];
  canalCeder.port1.onmessage = function () { var f = colaCeder.shift(); if (f) f(); };
  function ceder() { return new Promise(function (r) { colaCeder.push(r); canalCeder.port2.postMessage(0); }); }
  function colaBaja(codec, campo, max) {
    if (codec.state === 'closed' || codec[campo] <= max) return Promise.resolve();
    return new Promise(function (res) {
      var hecho = false;
      function fin() { if (hecho) return; hecho = true; try { codec.removeEventListener('dequeue', f); } catch (e) {} clearTimeout(t); res(); }
      function f() { if (codec.state === 'closed' || codec[campo] <= max) fin(); }
      try { codec.addEventListener('dequeue', f); } catch (e) {}
      var t = setTimeout(fin, 4000);
    });
  }
  function conLimite(promesa, ms, motivo) {
    /* NO solo setTimeout — Chrome lo frena en pestañas en segundo plano. Comprobamos
       el tiempo real cada segundo con Date.now(), que no se frena nunca. */
    var acabado = false, t0 = Date.now();
    return new Promise(function (res, rej) {
      promesa.then(function (v) { acabado = true; res(v); }, function (e) { acabado = true; rej(e); });
      var iv = setInterval(function () {
        if (acabado) { clearInterval(iv); return; }
        if (Date.now() - t0 >= ms) { clearInterval(iv); acabado = true; rej(new Error(motivo)); }
      }, Math.min(1000, ms / 4));
    });
  }
  function una(el, ev) {
    return new Promise(function (res, rej) {
      el.addEventListener(ev, res, { once: true });
      el.addEventListener('error', rej, { once: true });
    });
  }
  /* face-api solo acepta lienzos del DOM, no OffscreenCanvas */
  function lienzoDOM(w, h) {
    var c = document.createElement('canvas'); c.width = w; c.height = h; return c;
  }
  function lienzoNuevo(w, h) {
    if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
    var c = document.createElement('canvas'); c.width = w; c.height = h; return c;
  }

  var E = {
    archivos: [], trabajando: false, cancelar: false,
    refFoto: null, nombreReal: null, resultado: null
  };
  window.EscenasDebug = E;
  E.planificarTodo = function (analisis, refs, o) { return planificarTodo(analisis, refs, o); };   // diagnóstico

  /* ================= códecs ================= */
  function familiaCodec(c) {
    c = String(c || '');
    if (/^avc/.test(c)) return 'avc';
    if (/^hev|^hvc/.test(c)) return 'hevc';
    if (/^vp09|^vp9/.test(c)) return 'vp9';
    if (/^vp8/.test(c)) return 'vp8';
    if (/^av01/.test(c)) return 'av1';
    return c.split('.')[0];
  }
  async function configEncoder(w, h, fps, porProcesador) {
    var cands = (window.ESCENAS_CODECS && window.ESCENAS_CODECS.length) ? window.ESCENAS_CODECS
      : ['avc1.640033', 'avc1.640032', 'avc1.64002A', 'avc1.4D0032', 'avc1.42E032'];
    /* porProcesador: el codificador de la tarjeta gráfica ya se cayó una vez → por procesador */
    var modos = porProcesador ? ['prefer-software', 'no-preference'] : ['prefer-hardware', 'no-preference'];
    for (var i = 0; i < cands.length; i++) {
      for (var a = 0; a < modos.length; a++) {
        var cfg = {
          codec: cands[i], width: w, height: h,
          /* ~15 Mbps a 1080p30: generoso para preservar el detalle creado por el
             enfoque de dos pasos; YouTube re-comprime igualmente, pero nos llega
             el archivo intermedio con mucho más margen */
          bitrate: Math.min(15000000, Math.round(w * h * fps * 0.22)),
          framerate: fps, latencyMode: 'realtime',
          hardwareAcceleration: modos[a]
        };
        if (familiaCodec(cands[i]) === 'avc') cfg.avc = { format: 'avc' };
        try {
          var r = await VideoEncoder.isConfigSupported(cfg);
          if (r && r.supported) return cfg;
        } catch (e) { /* siguiente */ }
      }
    }
    return null;
  }

  /* ================= demux con mp4box (igual que el editor) ================= */
  function avcCaMano(b) {
    if (!b || b.SPS == null || b.PPS == null) return null;
    var sps = b.SPS || [], pps = b.PPS || [];
    var total = 7, i;
    for (i = 0; i < sps.length; i++) total += 2 + sps[i].nalu.length;
    for (i = 0; i < pps.length; i++) total += 2 + pps[i].nalu.length;
    var a = new Uint8Array(total), o = 0;
    a[o++] = b.configurationVersion == null ? 1 : b.configurationVersion;
    a[o++] = b.AVCProfileIndication;
    a[o++] = b.profile_compatibility;
    a[o++] = b.AVCLevelIndication;
    a[o++] = 0xFC | ((b.lengthSizeMinusOne == null ? 3 : b.lengthSizeMinusOne) & 3);
    a[o++] = 0xE0 | (sps.length & 0x1F);
    for (i = 0; i < sps.length; i++) {
      var n = sps[i].nalu;
      a[o++] = (n.length >> 8) & 255; a[o++] = n.length & 255;
      a.set(n, o); o += n.length;
    }
    a[o++] = pps.length & 255;
    for (i = 0; i < pps.length; i++) {
      var q = pps[i].nalu;
      a[o++] = (q.length >> 8) & 255; a[o++] = q.length & 255;
      a.set(q, o); o += q.length;
    }
    return a;
  }
  function descripcion(mp4, id) {
    var trak, entradas;
    try { trak = mp4.getTrackById(id); entradas = trak.mdia.minf.stbl.stsd.entries; }
    catch (e) { return null; }
    for (var i = 0; i < entradas.length; i++) {
      var b = entradas[i].avcC || entradas[i].hvcC || entradas[i].vpcC || entradas[i].av1C;
      if (!b) continue;
      if (entradas[i].avcC) {
        var m = null;
        try { m = avcCaMano(b); } catch (e) { m = null; }
        if (m && m.length > 7) return m;
      }
      if (b.data && b.data.length) {
        try { return new Uint8Array(b.data); } catch (e) { /* seguimos */ }
      }
      try {
        var s = new MP4Box.DataStream(undefined, 0, MP4Box.DataStream.BIG_ENDIAN);
        b.write(s);
        var u = new Uint8Array(s.buffer);
        if (u.length > 8) return u.subarray(8);
      } catch (e) { /* nada */ }
    }
    return null;
  }

  /* ================= demux WebM / MKV propio (sin librerías): así los .webm van por el
     motor rápido, igual que los MP4, y no dependen de reproducir el vídeo en pantalla ================= */
  function lectorArchivo(file) {
    var TAM = 8 * 1024 * 1024, cache = null, cacheIni = 0;
    return async function (pos, len) {
      if (len > TAM) return new Uint8Array(await file.slice(pos, pos + len).arrayBuffer());
      if (!cache || pos < cacheIni || pos + len > cacheIni + cache.length) {
        cacheIni = pos;
        cache = new Uint8Array(await file.slice(pos, Math.min(file.size, pos + TAM)).arrayBuffer());
      }
      return cache.subarray(pos - cacheIni, Math.min(cache.length, pos - cacheIni + len));
    };
  }
  function ebmlVint(b, o, conMarca) {
    var x = b[o];
    if (x === undefined || x === 0) return null;
    var n = 1, m = 0x80;
    while (!(x & m)) { n++; m >>= 1; }
    if (o + n > b.length) return null;
    var v = conMarca ? x : (x & (m - 1)), unos = (x & (m - 1)) === (m - 1);
    for (var i = 1; i < n; i++) { v = v * 256 + b[o + i]; if (b[o + i] !== 255) unos = false; }
    return { v: v, n: n, desconocido: !conMarca && unos };
  }
  function ebmlUint(b) { var v = 0; for (var i = 0; i < b.length; i++) v = v * 256 + b[i]; return v; }
  function ebmlFloat(b) {
    var dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return b.length === 4 ? dv.getFloat32(0) : b.length === 8 ? dv.getFloat64(0) : 0;
  }
  function ebmlHijos(b, cb) {
    var o = 0;
    while (o < b.length) {
      var id = ebmlVint(b, o, true); if (!id) break;
      var sz = ebmlVint(b, o + id.n, false); if (!sz) break;
      var ini = o + id.n + sz.n, fin = sz.desconocido ? b.length : Math.min(b.length, ini + sz.v);
      cb(id.v, b.subarray(ini, fin));
      o = fin;
    }
  }
  var WEBM_NIVEL1 = [0x1F43B675, 0x1C53BB6B, 0x1254C367, 0x1941A469, 0x1043A770, 0x114D9B74, 0x1549A966, 0x1654AE6B];
  async function demuxWebm(file, haceFalta) {
    var leer = lectorArchivo(file), tam = file.size;
    async function cab(pos) {
      var b = await leer(pos, 16);
      var id = ebmlVint(b, 0, true); if (!id) return null;
      var sz = ebmlVint(b, id.n, false); if (!sz) return null;
      return { id: id.v, ini: pos + id.n + sz.n, tam: sz.desconocido ? -1 : sz.v };
    }
    var h = await cab(0);
    if (!h || h.id !== 0x1A45DFA3) return null;
    var seg = await cab(h.ini + h.tam);
    if (!seg || seg.id !== 0x18538067) return null;
    var segFin = seg.tam < 0 ? tam : Math.min(tam, seg.ini + seg.tam);
    var escala = 1000000, durTotal = 0, pista = null, muestras = [], avisoLacing = false;

    function bloque(d, tcCluster, esSimple, refs) {
      var tr = ebmlVint(d, 0, false);
      if (!tr || !pista || tr.v !== pista.num) return;
      var o = tr.n, rel = (d[o] << 8 | d[o + 1]); if (rel & 0x8000) rel -= 0x10000;
      var flags = d[o + 2];
      if ((flags >> 1) & 3) { avisoLacing = true; return; }
      var cts = tcCluster + rel;
      var clave = esSimple ? !!(flags & 0x80) : !refs;
      if (!haceFalta(cts * escala / 1e9)) return;
      muestras.push({ cts: cts, timescale: 1e9 / escala, duration: 0, is_sync: clave, data: new Uint8Array(d.subarray(o + 3)) });
    }
    function cluster(b) {
      var tc = 0;
      ebmlHijos(b, function (id, d) {
        if (id === 0xE7) tc = ebmlUint(d);
        else if (id === 0xA3) bloque(d, tc, true, false);
        else if (id === 0xA0) {
          var blk = null, refs = false;
          ebmlHijos(d, function (id2, d2) { if (id2 === 0xA1) blk = d2; else if (id2 === 0xFB) refs = true; });
          if (blk) bloque(blk, tc, false, refs);
        }
      });
    }

    var pos = seg.ini, vueltas = 0;
    while (pos < segFin) {
      var e = await cab(pos);
      if (!e) break;
      if (++vueltas % 40 === 0) await ceder();
      if (e.id === 0x1549A966 || e.id === 0x1654AE6B) {
        var b = await leer(e.ini, e.tam);
        if (e.id === 0x1549A966) {
          ebmlHijos(b, function (id, d) { if (id === 0x2AD7B1) escala = ebmlUint(d); else if (id === 0x4489) durTotal = ebmlFloat(d); });
        } else {
          ebmlHijos(b, function (id, d) {
            if (id !== 0xAE || pista) return;
            var t = { num: 0, tipo: 0, codec: '', priv: null, w: 0, h: 0, dd: 0 };
            ebmlHijos(d, function (id2, d2) {
              if (id2 === 0xD7) t.num = ebmlUint(d2);
              else if (id2 === 0x83) t.tipo = ebmlUint(d2);
              else if (id2 === 0x86) t.codec = String.fromCharCode.apply(null, d2);
              else if (id2 === 0x63A2) t.priv = new Uint8Array(d2);
              else if (id2 === 0x23E383) t.dd = ebmlUint(d2);
              else if (id2 === 0xE0) ebmlHijos(d2, function (id3, d3) { if (id3 === 0xB0) t.w = ebmlUint(d3); else if (id3 === 0xBA) t.h = ebmlUint(d3); });
            });
            if (t.tipo === 1) pista = t;
          });
        }
        pos = e.ini + e.tam;
      } else if (e.id === 0x1F43B675) {
        if (e.tam >= 0) {
          cluster(await leer(e.ini, e.tam));
          pos = e.ini + e.tam;
        } else {
          /* cluster de tamaño desconocido: hasta el siguiente elemento de primer nivel */
          var fin = e.ini, trozo = await leer(e.ini, Math.min(segFin - e.ini, 64 * 1024 * 1024)), o = 0;
          while (o < trozo.length) {
            var id = ebmlVint(trozo, o, true); if (!id) break;
            if (WEBM_NIVEL1.indexOf(id.v) >= 0) break;
            var sz = ebmlVint(trozo, o + id.n, false); if (!sz) break;
            o += id.n + sz.n + sz.v;
          }
          cluster(trozo.subarray(0, Math.min(o, trozo.length)));
          pos = e.ini + o;
        }
      } else {
        if (e.tam < 0) break;
        pos = e.ini + e.tam;
      }
    }
    if (!pista) return null;
    for (var i = 0; i < muestras.length; i++) {
      var sig = muestras[i + 1];
      muestras[i].duration = sig && sig.cts > muestras[i].cts ? sig.cts - muestras[i].cts
        : (pista.dd ? Math.max(1, Math.round(pista.dd / escala)) : Math.round(1e9 / escala / 30));
    }
    var dur = durTotal ? durTotal * escala / 1e9
      : (muestras.length ? (muestras[muestras.length - 1].cts + muestras[muestras.length - 1].duration) * escala / 1e9 : 0);
    return { pista: pista, muestras: muestras, duracion: dur, lacing: avisoLacing };
  }
  function codecsWebm(p) {
    var c = p.codec;
    if (c === 'V_VP9') return [{ codec: 'vp09.00.10.08' }, { codec: 'vp09.01.10.08' }, { codec: 'vp09.02.10.10' }, { codec: 'vp09.03.10.10' }];
    if (c === 'V_VP8') return [{ codec: 'vp8' }];
    if (c === 'V_AV1') return [{ codec: 'av01.0.08M.08' }, { codec: 'av01.0.08M.10' }, { codec: 'av01.1.08M.08' }, { codec: 'av01.2.08M.10' }];
    if (c === 'V_MPEG4/ISO/AVC' && p.priv && p.priv.length > 7) {
      var hx = function (x) { return (x < 16 ? '0' : '') + x.toString(16).toUpperCase(); };
      return [{ codec: 'avc1.' + hx(p.priv[1]) + hx(p.priv[2]) + hx(p.priv[3]), description: p.priv }];
    }
    return [];
  }
  async function abrirFuenteWebm(file, rangos) {
    var MARGEN = 15;
    var quiero = (rangos && rangos.length) ? rangos.slice() : null;
    function haceFalta(t) {
      if (!quiero) return true;
      for (var i = 0; i < quiero.length; i++) if (t >= quiero[i].t0 - MARGEN && t <= quiero[i].t1 + 0.5) return true;
      return false;
    }
    var r = null;
    try { r = await demuxWebm(file, haceFalta); } catch (e) { r = null; }
    if (!r) { motivoLento = 'WebM ilegible'; return null; }
    if (!r.muestras.length) { motivoLento = 'sin fotogramas en los tramos'; return null; }
    var cands = codecsWebm(r.pista);
    if (!cands.length) { motivoLento = 'códec ' + r.pista.codec; return null; }
    var cfg = null, reserva = null;
    for (var i = 0; i < cands.length && !cfg; i++) {
      for (var a = 0; a < 2 && !cfg; a++) {
        var prueba = { codec: cands[i].codec, codedWidth: r.pista.w, codedHeight: r.pista.h,
          hardwareAcceleration: a === 0 ? 'prefer-hardware' : 'no-preference' };
        if (cands[i].description) prueba.description = cands[i].description;
        try { var sop = await VideoDecoder.isConfigSupported(prueba); if (!sop || !sop.supported) continue; } catch (e) { continue; }
        if (!reserva) reserva = prueba;
        if (await decodificaAlgo(prueba, r.muestras)) cfg = prueba;
      }
    }
    if (!cfg && reserva) cfg = reserva;
    if (!cfg) { motivoLento = 'códec no admitido: ' + r.pista.codec; return null; }
    var muestras = r.muestras;
    return {
      tipo: 'webcodecs', cfg: cfg, muestras: muestras, ancho: r.pista.w, alto: r.pista.h, duracion: r.duracion,
      cerrar: function () { muestras.length = 0; }
    };
  }

  var motivoLento = '';
  async function abrirFuente(file, rangos) {
    motivoLento = '';
    if (typeof VideoDecoder === 'undefined') { motivoLento = 'sin WebCodecs'; return null; }
    if (/\.(webm|mkv)$/i.test(file.name || '')) return await abrirFuenteWebm(file, rangos);
    if (typeof MP4Box === 'undefined') { motivoLento = 'sin mp4box'; return null; }
    if (!/\.(mp4|m4v|mov|qt)$/i.test(file.name || '')) {
      motivoLento = 'contenedor ' + ((file.name || '').split('.').pop() || '?').toUpperCase();
      return null;
    }
    if (file.size > 3000 * 1024 * 1024) { motivoLento = 'archivo demasiado grande'; return null; }

    var MARGEN = 15;
    var quiero = (rangos && rangos.length) ? rangos.slice() : null;
    function haceFalta(t) {
      if (!quiero) return true;
      for (var i = 0; i < quiero.length; i++) {
        if (t >= quiero[i].t0 - MARGEN && t <= quiero[i].t1 + 0.5) return true;
      }
      return false;
    }
    var mp4 = MP4Box.createFile();
    var muestras = [], pista = null, fallo = null;
    mp4.onError = function (e) { fallo = e; };
    mp4.onReady = function (i) {
      try {
        var t = i.videoTracks && i.videoTracks[0];
        if (!t) { fallo = new Error('sin pista de vídeo'); return; }
        pista = t;
        mp4.setExtractionOptions(t.id, null, { nbSamples: 500 });
        mp4.start();
      } catch (e) { fallo = e; }
    };
    mp4.onSamples = function (id, u, s) {
      for (var j = 0; j < s.length; j++) {
        var m = s[j];
        if (!haceFalta(m.cts / m.timescale)) continue;
        muestras.push({ cts: m.cts, timescale: m.timescale, duration: m.duration, is_sync: m.is_sync, data: new Uint8Array(m.data) });
      }
      try { mp4.releaseUsedSamples(id, s[s.length - 1].number); } catch (e) {}
    };
    try {
      var TROZO = 8 * 1024 * 1024;
      for (var pos = 0; pos < file.size && !fallo; pos += TROZO) {
        var parte = await file.slice(pos, Math.min(pos + TROZO, file.size)).arrayBuffer();
        parte.fileStart = pos;
        mp4.appendBuffer(parte);
        parte = null;
        if (((pos / TROZO) | 0) % 8 === 0) await ceder();
      }
      mp4.flush();
    } catch (e) { fallo = e; }

    if (!pista || !muestras.length) {
      motivoLento = pista ? 'sin fotogramas en los tramos' : 'mp4box no entiende el archivo';
      try { mp4.flush(); } catch (e) {}
      return null;
    }
    var desc = null;
    try { desc = descripcion(mp4, pista.id); } catch (e) { desc = null; }
    var codec = String(pista.codec || '');
    if (desc) codec = codec.replace(/^avc3/, 'avc1').replace(/^hev1/, 'hvc1');
    if (familiaCodec(codec) === 'vp9') desc = null;
    var fam = familiaCodec(codec);
    if (!desc && (fam === 'avc' || fam === 'hevc')) { motivoLento = 'sin configuración ' + fam; return null; }

    var variantes = [];
    if (desc) {
      variantes.push({ codec: codec, description: desc, hardwareAcceleration: 'prefer-hardware' });
      variantes.push({ codec: codec, description: desc, hardwareAcceleration: 'no-preference' });
      variantes.push({ codec: codec, description: desc, hardwareAcceleration: 'prefer-software' });
    }
    variantes.push({ codec: String(pista.codec || codec), hardwareAcceleration: 'no-preference' });
    var cfg = null, reserva = null;
    for (var w = 0; w < variantes.length && !cfg; w++) {
      var prueba = variantes[w];
      prueba.codedWidth = pista.video.width;
      prueba.codedHeight = pista.video.height;
      try {
        var sop = await VideoDecoder.isConfigSupported(prueba);
        if (!sop || !sop.supported) continue;
      } catch (e) { continue; }
      if (!reserva) reserva = prueba;
      if (await decodificaAlgo(prueba, muestras)) cfg = prueba;
    }
    if (!cfg && reserva) cfg = reserva;
    if (!cfg) { motivoLento = 'códec no admitido: ' + codec; return null; }
    return {
      tipo: 'webcodecs', cfg: cfg, muestras: muestras,
      ancho: pista.video.width, alto: pista.video.height,
      duracion: pista.duration / pista.timescale,
      cerrar: function () { muestras.length = 0; try { mp4.flush(); } catch (e) {} }
    };
  }
  async function decodificaAlgo(cfg, muestras) {
    var salieron = 0, fallo = false, dec;
    try {
      dec = new VideoDecoder({ output: function (f) { salieron++; f.close(); }, error: function () { fallo = true; } });
      dec.configure(cfg);
    } catch (e) { return false; }
    try {
      var puestos = 0;
      for (var i = 0; i < muestras.length && puestos < 90 && !fallo; i++) {
        var s = muestras[i];
        if (!puestos && !s.is_sync) continue;
        dec.decode(new EncodedVideoChunk({
          type: s.is_sync ? 'key' : 'delta',
          timestamp: Math.round((s.cts / s.timescale) * 1000000),
          duration: Math.round((s.duration / s.timescale) * 1000000),
          data: s.data
        }));
        puestos++;
      }
      await conLimite(dec.flush(), 15000, 'prueba colgada');
    } catch (e) { fallo = true; }
    try { dec.close(); } catch (e) {}
    return !fallo && salieron > 0;
  }
  async function abrirFuenteLenta(file) {
    var v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto';
    var url = URL.createObjectURL(file);
    v.src = url;
    try { await conLimite(una(v, 'loadedmetadata'), 20000, 'sin metadatos'); } catch (e) {}
    if (!v.videoWidth) { URL.revokeObjectURL(url); return null; }
    return {
      tipo: 'seek', video: v, ancho: v.videoWidth, alto: v.videoHeight, duracion: v.duration,
      cerrar: function () { v.removeAttribute('src'); v.load(); URL.revokeObjectURL(url); }
    };
  }

  /* ================= DETECTOR DE PERSONAS (Human + centernet)
     ============================================================
     Un modelo de IA (CenterNet, de Google, 3,9 MB) que detecta cuerpos
     humanos — no solo caras. Lo usamos para decidir si una escena tiene
     a alguien CERCA de la cámara o si es un plano general con figuras
     diminutas o un paisaje. Mucho más fiable que mirar solo el área de
     la cara: distingue un cuerpo real de un sombrero/silueta/falso
     positivo del detector de caras.
     Devuelve maxPersonH = altura (0..1) de la caja de la persona más
     grande del fotograma. Si no hay persona, 0. */
  var humanInst = null;
  var cargandoHuman = null;
  function cargarHuman() {
    if (cargandoHuman) return cargandoHuman;
    if (typeof Human === 'undefined' || !Human.Human) {
      cargandoHuman = Promise.resolve(null);
      return cargandoHuman;
    }
    cargandoHuman = (async function () {
      try {
        var base = new URL('../../modelos_persona/', location.href).href;
        var H = new Human.Human({
          modelBasePath: base,
          backend: 'webgl',
          cacheModels: false,
          warmup: 'none',
          face: { enabled: false },
          body: { enabled: false },
          hand: { enabled: false },
          gesture: { enabled: false },
          segmentation: { enabled: false },
          object: { enabled: true, modelPath: 'centernet.json', minConfidence: 0.25, iouThreshold: 0.4, maxDetected: 20 }
        });
        await H.load();
        humanInst = H;
        return H;
      } catch (e) {
        humanInst = null;
        return null;
      }
    })();
    return cargandoHuman;
  }
  /* v12.0: mide en UNA sola pasada la persona mas grande Y el caballo mas
     grande del fotograma (0..1 de alto). centernet ya detecta 'horse' como
     clase estandar, no hace falta otro modelo. El caballo sirve para reconocer
     al artista cuando canta a caballo de espaldas o de costado (idea de Diego
     para Joan Sebastian / charros), sin depender de verle la cara. */
  async function detectarPersonaYCaballo(lienzo) {
    try {
      if (!humanInst) return { persona: 0, caballo: 0 };
      var r = await humanInst.detect(lienzo, { object: { enabled: true } });
      if (!r || !r.object || !r.object.length) return { persona: 0, caballo: 0 };
      var maxH = 0, maxC = 0;
      for (var i = 0; i < r.object.length; i++) {
        var o = r.object[i];
        var hFrac = (o.box && o.box[3] ? o.box[3] : 0) / lienzo.height;
        if (o.label === 'person') { if (hFrac > maxH) maxH = hFrac; }
        else if (o.label === 'horse') { if (hFrac > maxC) maxC = hFrac; }
      }
      return { persona: maxH, caballo: maxC };
    } catch (e) { return { persona: 0, caballo: 0 }; }
  }
  /* mide la altura (0..1) de la persona más grande del fotograma */
  async function alturaPersonaMaxima(lienzo) {
    var d = await detectarPersonaYCaballo(lienzo);
    return d.persona;
  }

  /* ================= reconocimiento de caras ================= */
  var cargandoModelos = null;
  function cargarModelos() {
    if (!cargandoModelos) {
      cargandoModelos = (async function () {
        var tf = faceapi.tf;
        try { await tf.setBackend('webgl'); await tf.ready(); }
        catch (e) { await tf.setBackend('cpu'); await tf.ready(); }
        var M = window.MODELOS_ESCENAS;
        async function red(nombre, neta) {
          var d = M[nombre];
          var bin = Uint8Array.from(atob(d.bin), function (c) { return c.charCodeAt(0); }).buffer;
          var mapa = tf.io.decodeWeights(bin, d.manifest[0].weights);
          await neta.loadFromWeightMap(mapa);
        }
        await red('tiny', faceapi.nets.tinyFaceDetector);
        await red('marcas', faceapi.nets.faceLandmark68Net);
        await red('firma', faceapi.nets.faceRecognitionNet);
        /* hombre / mujer: ayuda a no confundir a la protagonista con un actor (o al revés) */
        if (M.edad) { try { await red('edad', faceapi.nets.ageGenderNet); E.conGenero = true; } catch (e) { E.conGenero = false; } }
        return tf.getBackend();
      })();
      cargandoModelos.catch(function () { cargandoModelos = null; });
    }
    return cargandoModelos;
  }
  /* devuelve [{d, caja(fracción), area}] de un lienzo ya escalado */
  async function detectarCaras(lienzo) {
    var r = await analizarLienzo(lienzo);
    return r.caras;
  }
  /* mirada completa de una muestra: cuenta TODAS las caras (barato) y saca la firma
     solo de las grandes — en una toma del público con 12 caras, firmar las 12 es lo
     que hacía lento el análisis y no aporta nada */
  var lienzoRecorte = null, lienzoCara = null, lienzoTesela = null;
  /* firma (huella de 128 números) de una cara dada su caja en 'fuente' (px) */
  async function firmaDeCaja(fuente, bx, by, bw, bh) {
    if (!lienzoRecorte) lienzoRecorte = lienzoDOM(192, 192);
    var m = Math.max(bw, bh) * 0.85;
    var x0 = Math.max(0, bx + bw / 2 - m), y0 = Math.max(0, by + bh / 2 - m);
    var w = Math.min(fuente.width - x0, m * 2), h = Math.min(fuente.height - y0, m * 2);
    var cx = lienzoRecorte.getContext('2d');
    cx.fillStyle = '#000'; cx.fillRect(0, 0, 192, 192);
    cx.drawImage(fuente, x0, y0, w, h, 0, 0, 192, 192);
    try {
      var q1 = faceapi.detectSingleFace(lienzoRecorte, new faceapi.TinyFaceDetectorOptions({ inputSize: 160, scoreThreshold: 0.3 })).withFaceLandmarks();
      if (E.conGenero) q1 = q1.withAgeAndGender();
      var uno = await q1.withFaceDescriptor();
      if (uno) return { d: Array.from(uno.descriptor), debil: false, g: uno.gender || null, gp: uno.genderProbability || 0 };
    } catch (e) {}
    /* plan B (caras pequeñas o borrosas, típicas de películas y TV antiguas): el detector no
       la vuelve a encontrar en el recorte, así que se sacan los rasgos directamente sobre la
       caja que ya teníamos, se endereza la cara y se firma */
    try {
      if (!lienzoCara) lienzoCara = lienzoDOM(150, 150);
      var q = Math.max(bw, bh) * 1.25;
      var qx = bx + bw / 2 - q / 2, qy = by + bh / 2 - q / 2;
      var cc = lienzoCara.getContext('2d');
      cc.fillStyle = '#000'; cc.fillRect(0, 0, 150, 150);
      cc.drawImage(fuente, qx, qy, q, q, 0, 0, 150, 150);
      var lm = await faceapi.detectFaceLandmarks(lienzoCara);
      if (!lm) return null;
      var alineada = await faceapi.extractFaces(lienzoCara, [lm.align()]);
      if (!alineada || !alineada.length) return null;
      var d = await faceapi.computeFaceDescriptor(alineada[0]);
      if (!d) return null;
      var ge = null;
      if (E.conGenero) { try { ge = await faceapi.nets.ageGenderNet.predictAgeAndGender(alineada[0]); } catch (e) { ge = null; } }
      return { d: Array.from(d.length === 128 ? d : d[0]), debil: true, g: ge ? ge.gender : null, gp: ge ? ge.genderProbability : 0 };
    } catch (e) { return null; }
  }
  /* ROPA: colores de lo que hay justo debajo de la cara (el traje, el vestido). Dentro de un
     mismo vídeo el personaje suele llevar la misma ropa: sirve para reconocerle de perfil o
     con la cara borrosa, cuando la cara sola no basta */
  var lienzoRopa = null;
  function histoRopa(fuente, bx, by, bw, bh) {
    var x0 = Math.max(0, bx - bw * 0.6), x1 = Math.min(fuente.width, bx + bw * 1.6);
    var y0 = Math.min(fuente.height, by + bh * 1.15), y1 = Math.min(fuente.height, by + bh * 3.0);
    if (y1 - y0 < bh * 0.8 || x1 - x0 < bw) return null;
    if (!lienzoRopa) lienzoRopa = lienzoDOM(24, 24);
    var cx = lienzoRopa.getContext('2d', { willReadFrequently: true });
    cx.drawImage(fuente, x0, y0, x1 - x0, y1 - y0, 0, 0, 24, 24);
    var d = cx.getImageData(0, 0, 24, 24).data, h = new Float32Array(20);
    for (var i = 0; i < d.length; i += 4) {
      var r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255;
      var mx = Math.max(r, g, b), mn = Math.min(r, g, b), sat = mx > 0 ? (mx - mn) / mx : 0;
      if (sat > 0.25 && mx > 0.15) {
        var hue = mx === r ? ((g - b) / (mx - mn) + 6) % 6 : mx === g ? (b - r) / (mx - mn) + 2 : (r - g) / (mx - mn) + 4;
        h[Math.min(11, Math.floor(hue * 2))]++;
      } else h[12 + Math.min(7, Math.floor(mx * 8))]++;
    }
    var tot = d.length / 4;
    for (var k = 0; k < 20; k++) h[k] /= tot;
    return Array.from(h);
  }
  function firmarCaras(det, lienzo, alta) {
    return (async function () {
      var caras = [];
      det.sort(function (a, b) { return b.w * b.h - a.w * a.h; });
      var top = det.slice(0, det.length <= 3 ? 3 : 2);       // firma solo de las 2-3 mayores
      var k = (alta && alta.width > lienzo.width) ? alta.width / lienzo.width : 1, fuente = k > 1 ? alta : lienzo;
      for (var i = 0; i < top.length; i++) {
        var b = top[i];
        var f = await firmaDeCaja(fuente, b.x * k, b.y * k, b.w * k, b.h * k);
        var ropa = null;
        try { ropa = histoRopa(fuente, b.x * k, b.y * k, b.w * k, b.h * k); } catch (e) { ropa = null; }
        if (f) caras.push({
          d: f.d, debil: f.debil, g: f.g, gp: f.gp, ropa: ropa,
          caja: [b.x / lienzo.width, b.y / lienzo.height, (b.x + b.w) / lienzo.width, (b.y + b.h) / lienzo.height],
          area: (b.w * b.h) / (lienzo.width * lienzo.height)
        });
      }
      return caras;
    })();
  }
  async function analizarLienzo(lienzo, alta, inputSize) {
    await cargarModelos();
    /* confianza mínima subida a 0.6 (antes 0.4): filtra falsos positivos típicos
       (sombreros, siluetas en paisaje) que colaban en vídeos antiguos de cine */
    var det = await faceapi.detectAllFaces(lienzo, new faceapi.TinyFaceDetectorOptions({ inputSize: inputSize || 416, scoreThreshold: 0.6 }));
    var lado = Math.max(lienzo.width, lienzo.height);
    det = det.filter(function (d) { return d.box.width >= lado * 0.022 && d.box.height >= lado * 0.022; })
      .map(function (d) { return { x: d.box.x, y: d.box.y, w: d.box.width, h: d.box.height }; });
    var nCaras = det.length, maxArea = 0;
    det.forEach(function (d) { maxArea = Math.max(maxArea, (d.w * d.h) / (lienzo.width * lienzo.height)); });
    /* detector de personas y caballo (centernet) — en paralelo con el de caras.
       maxPersonH = altura de la persona más grande; maxCaballo = del caballo. */
    var _pc = await detectarPersonaYCaballo(lienzo);
    var maxPersonH = _pc.persona, maxCaballo = _pc.caballo;
    if (!nCaras) return { caras: [], nCaras: 0, maxArea: 0, maxPersonH: maxPersonH, maxCaballo: maxCaballo };
    return { caras: await firmarCaras(det, lienzo, alta), nCaras: nCaras, maxArea: maxArea, maxPersonH: maxPersonH, maxCaballo: maxCaballo };
  }
  /* MOSAICO: para planos generales (él/ella de cuerpo entero en un escenario, con los
     mariachis): la imagen grande se parte en 6 trozos solapados y se busca en cada uno con el
     detector ampliado, así una cara de 30 px también se encuentra */
  async function analizarMosaico(grande) {
    await cargarModelos();
    var W = grande.width, H = grande.height, cols = 3, filas = 2;
    var tw = Math.round(W / cols * 1.3), th = Math.round(H / filas * 1.3);
    if (!lienzoTesela || lienzoTesela.width !== tw || lienzoTesela.height !== th) lienzoTesela = lienzoDOM(tw, th);
    var cx = lienzoTesela.getContext('2d'), todas = [];
    for (var r = 0; r < filas; r++) for (var c = 0; c < cols; c++) {
      var x0 = Math.round(Math.min(W - tw, Math.max(0, (c + 0.5) * W / cols - tw / 2)));
      var y0 = Math.round(Math.min(H - th, Math.max(0, (r + 0.5) * H / filas - th / 2)));
      cx.drawImage(grande, x0, y0, tw, th, 0, 0, tw, th);
      var det = await faceapi.detectAllFaces(lienzoTesela, new faceapi.TinyFaceDetectorOptions({ inputSize: 608, scoreThreshold: 0.6 }));
      det.forEach(function (d) { todas.push({ x: d.box.x + x0, y: d.box.y + y0, w: d.box.width, h: d.box.height, s: d.score }); });
    }
    todas.sort(function (a, b) { return b.s - a.s; });
    var unicas = [];
    todas.forEach(function (a) {
      var dup = unicas.some(function (b) {
        var ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)), iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
        return ix * iy > 0.3 * Math.min(a.w * a.h, b.w * b.h);
      });
      if (!dup && a.w >= Math.max(W, H) * 0.014) unicas.push(a);
    });
    var maxArea = 0;
    unicas.forEach(function (d) { maxArea = Math.max(maxArea, (d.w * d.h) / (W * H)); });
    var _pc2 = await detectarPersonaYCaballo(grande);
    var maxPersonH = _pc2.persona, maxCaballo = _pc2.caballo;
    if (!unicas.length) return { caras: [], nCaras: 0, maxArea: 0, maxPersonH: maxPersonH, maxCaballo: maxCaballo };
    return { caras: await firmarCaras(unicas, grande, null), nCaras: unicas.length, maxArea: maxArea, maxPersonH: maxPersonH, maxCaballo: maxCaballo };
  }


  /* ================= detector de LETRAS (red de detección de texto de PaddleOCR,
     convertida a TensorFlow.js; corre en la tarjeta gráfica como las caras) ================= */
  var TW = 512, TH = 288;
  var cargandoTexto = null;
  function cargarTexto() {
    if (!cargandoTexto) {
      cargandoTexto = (async function () {
        await cargarModelos();
        var tf = faceapi.tf, M = window.MODELO_TEXTO;
        if (!M) throw new Error('falta el modelo de letras');
        var bin = Uint8Array.from(atob(M.bin), function (c) { return c.charCodeAt(0); }).buffer;
        var mod = await tf.loadGraphModel(tf.io.fromMemory({
          modelTopology: M.topologia, weightSpecs: M.pesos, weightData: bin, signature: M.firma
        }));
        var z = tf.zeros([1, TH, TW, 3]);
        var r = mod.execute(z);
        await r.data();
        tf.dispose([z, r]);
        return mod;
      })();
      cargandoTexto.catch(function () { cargandoTexto = null; });
    }
    return cargandoTexto;
  }
  /* lienzo TW×TH (el vídeo encajado con bandas negras) → cajas en fracción del VÍDEO */
  async function detectarTexto(lienzo, mapa) {
    var mod = await cargarTexto();
    var tf = faceapi.tf;
    var prob = tf.tidy(function () {
      var x = tf.browser.fromPixels(lienzo).toFloat().div(255);
      x = tf.reverse(x, -1);                                   // BGR, como el original
      x = x.sub(tf.tensor1d([0.485, 0.456, 0.406])).div(tf.tensor1d([0.229, 0.224, 0.225]));
      var y = mod.execute(x.expandDims(0));
      return y.reshape([TH, TW]);
    });
    var d = await prob.data();
    prob.dispose();
    var cajas = L.cajasTexto(d, TW, TH);
    if (!mapa) return cajas;
    return cajas.map(function (c) {
      function fx(v) { return Math.max(0, Math.min(1, (v * TW - mapa.ox) / mapa.dw)); }
      function fy(v) { return Math.max(0, Math.min(1, (v * TH - mapa.oy) / mapa.dh)); }
      return { x0: fx(c.x0), y0: fy(c.y0), x1: fx(c.x1), y1: fy(c.y1), s: c.s };
    }).filter(function (c) { return c.x1 - c.x0 > 0.002 && c.y1 - c.y0 > 0.002; });
  }

  /* libera la memoria de la tarjeta gráfica al acabar el análisis */
  function liberarGPU() {
    try {
      if (cargandoTexto) cargandoTexto.then(function (m) { try { m.dispose(); } catch (e) {} }).catch(function () {});
      cargandoTexto = null;
      ['tinyFaceDetector', 'faceLandmark68Net', 'faceRecognitionNet', 'ageGenderNet'].forEach(function (n) {
        try { faceapi.nets[n].dispose(); } catch (e) {}
      });
      cargandoModelos = null;
      lienzoRecorte = null;
    } catch (e) {}
  }

  /* ================= nombre: corrector y foto de referencia ================= */
  function normalN(x) { return String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }
  function titulo(x) { return x.replace(/(^|\s)(\S)/g, function (m, a, b) { return a + b.toUpperCase(); }); }
  async function corregirNombre(nombre) {
    try {
      var u = 'https://es.wikipedia.org/w/api.php?action=query&list=search&format=json&origin=*&srlimit=1&srinfo=suggestion&srsearch=' + encodeURIComponent(nombre);
      var r = await conLimite(fetch(u).then(function (x) { return x.json(); }), 8000, 'lento');
      var sug = r && r.query && r.query.searchinfo && r.query.searchinfo.suggestion;
      if (sug && normalN(sug) !== normalN(nombre)) return titulo(sug);
      return null;
    } catch (e) { return null; }
  }
  /* v12.3: ¿la descripción de Wikidata encaja con el OFICIO que puso Diego?
     (actor, futbolista, cantante...). Compara por raíz de 3 letras para que
     "actor" case con "actriz", etc. Sirve para elegir al XY correcto cuando
     hay varios con el mismo nombre. */
  function _normBasico(s) { return (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim(); }
  function _oficioCoincide(desc, hint) {
    var d = _normBasico(desc), h = _normBasico(hint);
    if (!h || !d) return false;
    var pal = h.split(/[^a-z0-9]+/).filter(function (w) { return w.length >= 3; });
    var dw = d.split(/[^a-z0-9]+/);
    return pal.some(function (p) {
      if (d.indexOf(p) >= 0) return true;
      var raiz = p.slice(0, 3);
      return dw.some(function (w) { return w.indexOf(raiz) === 0; });
    });
  }
  function _sexoDeEntidad(c) {
    try {
      var v = c.P21 && c.P21[0] && c.P21[0].mainsnak.datavalue ? c.P21[0].mainsnak.datavalue.value.id : null;
      if (v === 'Q6581097') return 'male';
      if (v === 'Q6581072') return 'female';
    } catch (e) {}
    return null;
  }
  /* v12.3: ahora respeta la PISTA de oficio y el SEXO para elegir a la persona
     correcta — ya no se queda con el más famoso a secas. */
  async function buscarFicha(nombre, pista, sexo) {
    try {
      var base = 'https://www.wikidata.org/w/api.php?format=json&origin=*';
      var s = await conLimite(fetch(base + '&action=wbsearchentities&type=item&limit=8&language=es&uselang=es&search=' + encodeURIComponent(nombre)).then(function (r) { return r.json(); }), 9000, 'lento');
      var ids = (s.search || []).map(function (x) { return x.id; });
      if (!ids.length) return null;
      var e = await conLimite(fetch(base + '&action=wbgetentities&props=claims|descriptions|labels|sitelinks&languages=es|en&ids=' + ids.join('|')).then(function (r) { return r.json(); }), 9000, 'lento');
      var mejor = null, mejorScore = -Infinity;
      for (var k = 0; k < ids.length; k++) {
        var ent = e.entities[ids[k]], c = (ent && ent.claims) || {};
        var humano = (c.P31 || []).some(function (x) { return x.mainsnak.datavalue && x.mainsnak.datavalue.value.id === 'Q5'; });
        if (!humano) continue;
        var desc = ((ent.descriptions || {}).es || {}).value || ((ent.descriptions || {}).en || {}).value || '';
        var fama = Object.keys(ent.sitelinks || {}).length;
        var oficioMatch = pista ? _oficioCoincide(desc, pista) : false;
        var sexoEnt = _sexoDeEntidad(c);
        var sexoMatch = sexo && sexoEnt && sexoEnt === sexo;
        var sexoMismatch = sexo && sexoEnt && sexoEnt !== sexo;
        var score = fama + (oficioMatch ? 100000 : 0) + (sexoMatch ? 10000 : 0) - (sexoMismatch ? 100000 : 0);
        if (score > mejorScore) {
          mejorScore = score;
          var p18 = c.P18 && c.P18[0].mainsnak.datavalue ? c.P18[0].mainsnak.datavalue.value : null;
          mejor = {
            nombre: ((ent.labels && (ent.labels.es || ent.labels.en)) || {}).value || nombre,
            desc: desc, fama: fama,
            foto: p18 ? 'https://commons.wikimedia.org/wiki/Special:FilePath/' + encodeURIComponent(p18) + '?width=700' : null
          };
        }
      }
      return mejor;
    } catch (e) { return null; }
  }
  async function firmaDeFoto(url) {
    try {
      var b = await conLimite(fetch(url).then(function (r) { return r.blob(); }), 15000, 'lento');
      var bmp = await createImageBitmap(b);
      var k = Math.min(1, 640 / Math.max(bmp.width, bmp.height));
      var c = lienzoDOM(Math.round(bmp.width * k), Math.round(bmp.height * k));
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      bmp.close();
      var caras = await detectarCaras(c);
      caras.sort(function (a, b2) { return b2.area - a.area; });
      return caras.length ? caras[0].d : null;
    } catch (e) { return null; }
  }

  /* ================= FASE 1: análisis de un vídeo ================= */
  /* las estadísticas van por tercios del vídeo: así un título que solo sale unos
     segundos al principio también se detecta (en su tercio se repite mucho) */
  function nuevoAnalisis(sw, sh) {
    var OW = 320, OH = Math.max(16, Math.round(320 * sh / sw));
    var terc = [];
    for (var k = 0; k < 3; k++) {
      terc.push({ n: 0, media: new Float32Array(OW * OH), M2: new Float32Array(OW * OH),
        bordes: new Float32Array(OW * OH), conBorde: new Float32Array(OW * OH) });
    }
    return { muestras: [], subTextos: [], cortesFinos: [], OW: OW, OH: OH, terc: terc, lienzoStats: lienzoNuevo(OW, OH),
      lienzoBordes: lienzoNuevo(OW, OH), plano: null, nPlanos: 0, minis: [],
      relX: new Float32Array(OW * OH), relY: new Float32Array(OW * OH), relM: new Float32Array(OW * OH), relN: new Uint16Array(OW * OH),
      gris: new Float32Array(OW * OH) };
  }
  /* LOGOS: un logo sigue en el mismo sitio y con el MISMO dibujo aunque cambie el plano;
     el decorado no. Por cada plano se saca el relieve medio (hacia dónde sube la luz en
     cada píxel); un logo da el mismo relieve en casi todos los planos, una textura
     cualquiera (ropa, pelo, público) da relieves que se anulan entre sí. */
  function bordesPlano(an, fuente, sw, sh, corte) {
    var OW = an.OW, OH = an.OH;
    var x = an.lienzoBordes.getContext('2d', { willReadFrequently: true });
    x.drawImage(fuente, 0, 0, sw, sh, 0, 0, OW, OH);
    var d = x.getImageData(0, 0, OW, OH).data;
    var nuevo = corte || !an.plano;
    if (nuevo) { cierraPlano(an); an.plano = { n: 0, dx: new Float32Array(OW * OH), dy: new Float32Array(OW * OH), mini: null }; }
    var P = an.plano, g = an.gris;
    P.n++;
    for (var p = 0, q = 0; p < OW * OH; p++, q += 4) g[p] = d[q] * 0.299 + d[q + 1] * 0.587 + d[q + 2] * 0.114;
    if (nuevo) P.mini = miniatura(g, OW, OH);
    for (var y = 0; y < OH; y++) {
      for (var xx = 0; xx < OW; xx++) {
        var i = y * OW + xx;
        if (xx < OW - 1) P.dx[i] += g[i + 1] - g[i];
        if (y < OH - 1) P.dy[i] += g[i + OW] - g[i];
      }
    }
  }
  /* miniatura 32×18 sin el brillo medio: para saber si un plano es el MISMO ángulo que otro */
  function miniatura(g, W, H) {
    var m = new Float32Array(32 * 18), c = new Float32Array(32 * 18), media = 0;
    for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) {
      var k = Math.min(17, Math.floor(y * 18 / H)) * 32 + Math.min(31, Math.floor(x * 32 / W));
      m[k] += g[y * W + x]; c[k]++;
    }
    for (var i = 0; i < m.length; i++) { m[i] /= Math.max(1, c[i]); media += m[i]; }
    media /= m.length;
    for (var j = 0; j < m.length; j++) m[j] -= media;
    return m;
  }
  function cierraPlano(an) {
    var P = an.plano;
    an.plano = null;
    if (!P || P.n < 2) return;
    /* un ángulo de cámara que vuelve (entrevista plano-contraplano) cuenta UNA sola vez:
       si no, su decorado parecería un logo */
    for (var a = 0; a < an.minis.length; a++) {
      var s = 0, M = an.minis[a];
      for (var i = 0; i < M.length; i++) s += Math.abs(M[i] - P.mini[i]);
      if (s / M.length < 16) return;
    }
    an.minis.push(P.mini);
    an.nPlanos++;
    for (var p = 0; p < P.dx.length; p++) {
      var mx = P.dx[p] / P.n, my = P.dy[p] / P.n;
      var mg = Math.sqrt(mx * mx + my * my);
      an.relX[p] += mx; an.relY[p] += my; an.relM[p] += mg;
      if (mg >= 8) an.relN[p]++;
    }
  }
  function dilatar(mask, W, H, r) {
    var out = new Uint8Array(W * H);
    for (var y = 0; y < H; y++) for (var x = 0; x < W; x++) {
      if (!mask[y * W + x]) continue;
      for (var yy = Math.max(0, y - r); yy <= Math.min(H - 1, y + r); yy++)
        for (var xx = Math.max(0, x - r); xx <= Math.min(W - 1, x + r); xx++) out[yy * W + xx] = 1;
    }
    return out;
  }
  /* máscara cruda de logos; 'nivel' la hace más exigente (0 = normal … 3 = muy estricta) */
  function mascaraNivel(an, nivel) {
    var OW = an.OW, OH = an.OH;
    var mask = new Uint8Array(OW * OH);
    if (an.nPlanos >= 4) {
      var nP = an.nPlanos, exige = Math.min(0.97, Math.max(0.8, 1.7 / Math.sqrt(nP)) + nivel * 0.05);
      var vMin = 12 + nivel * 5, nMin = nP * Math.min(0.95, 0.6 + nivel * 0.12);
      for (var p = 0; p < OW * OH; p++) {
        var vx = an.relX[p] / nP, vy = an.relY[p] / nP, v = Math.sqrt(vx * vx + vy * vy);
        /* relieve fuerte, presente en la mayoría de los planos y el mismo en todos */
        if (v >= vMin && an.relN[p] >= nMin && v >= (an.relM[p] / nP) * exige) mask[p] = 1;
      }
    } else {
      /* casi un solo plano: lo quieto y nítido en (casi) todo el vídeo */
      var tercs = an.terc.filter(function (T) { return T.n >= 5; });
      var hace = tercs.length >= 2 ? 2 : 1;
      var sMax = 10 - nivel * 2, bMin = 26 + nivel * 8;
      for (var p2 = 0; p2 < OW * OH; p2++) {
        var n = 0;
        tercs.forEach(function (T) {
          var std = Math.sqrt(Math.max(0, T.M2[p2] / T.n));
          var bordeMedio = T.bordes[p2] / T.n, frec = T.conBorde[p2] / T.n;
          if ((std < sMax && bordeMedio > bMin) || (frec > 0.55 + nivel * 0.1 && bordeMedio > bMin - 4)) n++;
        });
        if (tercs.length && n >= hace) mask[p2] = 1;
      }
    }
    return dilatar(mask, OW, OH, 2);                    // las letras de un logo se juntan en una caja
  }
  function cuentaLogos(mask, W, H) {
    return L.cajasDeMascara(mask, W, H, 0.0015).filter(function (b) {
      return !(b.x1 - b.x0 > 0.45 || b.y1 - b.y0 > 0.35 || (b.x1 - b.x0) * (b.y1 - b.y0) > 0.08);
    }).length;
  }
  function mascaraDeLogos(an, letras) {
    if (!an.relX) return { mask: new Uint8Array(an.OW * an.OH || 1), W: an.OW || 1, H: an.OH || 1 };   // (plan rehecho sin datos de imagen)
    cierraPlano(an);
    var OW = an.OW, OH = an.OH;
    /* si salen "logos" por todas partes, no son logos sino el decorado: se exige más;
       y si ni así, no se persigue nada con zoom (mejor sin zoom que un zoom absurdo) */
    var mask = null;
    for (var nivel = 0; nivel <= 3; nivel++) {
      var m = mascaraNivel(an, nivel);
      if (cuentaLogos(m, OW, OH) <= 4) { mask = m; break; }
    }
    if (!mask) mask = new Uint8Array(OW * OH);
    if (letras && letras.fijas) {                       // nombre de canal / marca de agua con letras
      for (var y = 0; y < OH; y++) for (var x = 0; x < OW; x++) {
        var gx = Math.floor(x / OW * letras.GW), gy = Math.floor(y / OH * letras.GH);
        if (letras.fijas[gy * letras.GW + gx]) mask[y * OW + x] = 1;
      }
    }
    return { mask: mask, W: OW, H: OH };
  }
  function acumulaStats(an, fuente, sw, sh, frac) {
    var OW = an.OW, OH = an.OH;
    var T = an.terc[Math.max(0, Math.min(2, Math.floor((frac || 0) * 3)))];
    var x = an.lienzoStats.getContext('2d', { willReadFrequently: true });
    x.drawImage(fuente, 0, 0, sw, sh, 0, 0, OW, OH);
    var d = x.getImageData(0, 0, OW, OH).data;
    T.n++;
    for (var p = 0, q = 0; p < OW * OH; p++, q += 4) {
      var g = d[q] * 0.299 + d[q + 1] * 0.587 + d[q + 2] * 0.114;
      var delta = g - T.media[p];
      T.media[p] += delta / T.n;
      T.M2[p] += delta * (g - T.media[p]);
      var dx = p % OW < OW - 1 ? Math.abs((d[q + 4] * 0.299 + d[q + 5] * 0.587 + d[q + 6] * 0.114) - g) : 0;
      var dy = p < OW * (OH - 1) ? Math.abs((d[q + OW * 4] * 0.299 + d[q + OW * 4 + 1] * 0.587 + d[q + OW * 4 + 2] * 0.114) - g) : 0;
      var borde = dx + dy;
      T.bordes[p] += borde;
      if (borde > 30) T.conBorde[p]++;
    }
  }
  function mascaraDeStats(an) {
    var OW = an.OW, OH = an.OH;
    var mask = new Uint8Array(OW * OH);
    for (var k = 0; k < 3; k++) {
      var T = an.terc[k];
      if (T.n < 5) continue;
      for (var p = 0; p < OW * OH; p++) {
        var std = Math.sqrt(Math.max(0, T.M2[p] / T.n));
        var bordeMedio = T.bordes[p] / T.n;
        var frec = T.conBorde[p] / T.n;
        /* quieto y nítido = logo · letras que van y vienen en el mismo sitio = título o rótulo */
        if ((std < 10 && bordeMedio > 26) || (frec > 0.55 && bordeMedio > 22)) mask[p] = 1;
      }
    }
    return { mask: mask, W: OW, H: OH };
  }

  async function analizarVideo(item, paso, alAvanzar) {
    var fuente = await abrirFuente(item.file, null);
    var lento = !fuente;
    if (!fuente) fuente = await abrirFuenteLenta(item.file);
    if (!fuente) throw new Error('no he podido abrir ' + item.file.name + (motivoLento ? ' (' + motivoLento + ')' : ''));

    var sw = fuente.ancho, sh = fuente.alto;
    var an = nuevoAnalisis(sw, sh);
    /* dos tamaños: uno normal para detectar, y uno grande de reserva para cuando
       no ve ninguna cara (caras pequeñas de plano lejano de concierto) */
    var AW = 480, AH = Math.max(16, Math.round(480 * sh / sw));
    var GW = Math.min(1920, sw), GH = Math.max(16, Math.round(GW * sh / sw));
    /* lienzos grandes reutilizados (crear cientos nuevos frena el navegador) */
    var poolG = [], iPool = 0;
    for (var pg = 0; pg < 8; pg++) poolG.push(lienzoDOM(GW, GH));
    var lienzoA = lienzoDOM(AW, AH);
    var ctxA = lienzoA.getContext('2d', { willReadFrequently: false });

    /* detector de cambio de plano: se compara cada muestra con la anterior en pequeñito */
    var CW = 32, CH = 18;
    var lienzoCorte = lienzoDOM(CW, CH);
    var ctxCorte = lienzoCorte.getContext('2d', { willReadFrequently: true });
    var grisPrevio = null;
    function huboCorte() {
      ctxCorte.drawImage(lienzoA, 0, 0, AW, AH, 0, 0, CW, CH);
      var d = ctxCorte.getImageData(0, 0, CW, CH).data;
      var g = new Float32Array(CW * CH);
      for (var p = 0; p < CW * CH; p++) g[p] = d[p * 4] * 0.299 + d[p * 4 + 1] * 0.587 + d[p * 4 + 2] * 0.114;
      /* los flashes y luces de concierto suben o bajan TODO el cuadro a la vez:
         restando el brillo medio de cada cuadro, un flash ya no parece un corte */
      var media = 0;
      for (var q0 = 0; q0 < g.length; q0++) media += g[q0];
      media /= g.length;
      for (var q1 = 0; q1 < g.length; q1++) g[q1] -= media;
      var corte = false;
      if (grisPrevio) {
        var suma = 0;
        for (var q = 0; q < g.length; q++) suma += Math.abs(g[q] - grisPrevio[q]);
        corte = (suma / g.length) > 26;
        if (corte) {
          /* ¿es la misma imagen movida (paneo, la cámara sigue al personaje)? se prueba
             desplazándola unos píxeles: si así coincide, no es un cambio de plano */
          for (var dy = -3; dy <= 3 && corte; dy++) for (var dx = -5; dx <= 5 && corte; dx++) {
            var sd = 0, nd = 0;
            for (var y = Math.max(0, dy); y < CH + Math.min(0, dy); y++) for (var x = Math.max(0, dx); x < CW + Math.min(0, dx); x++) {
              sd += Math.abs(g[y * CW + x] - grisPrevio[(y - dy) * CW + (x - dx)]); nd++;
            }
            if (nd > CW * CH * 0.5 && sd / nd < 22) corte = false;
          }
        }
      }
      grisPrevio = g;
      return { corte: corte, mini: g };
    }

    /* CORTES EXACTOS: cada fotograma decodificado se compara con el anterior (en
       miniatura y sin el brillo medio). Un salto brusco y aislado es un cambio de plano:
       se apunta su instante exacto, y se pide una muestra nada más empezar el plano nuevo,
       para que ningún plano (ni uno de medio segundo) se quede sin mirar. */
    var MW = 384, MH = Math.max(16, Math.round(384 * sh / sw));
    var lienzoMed = lienzoDOM(MW, MH), ctxMed = lienzoMed.getContext('2d');
    var lienzoFino = lienzoDOM(CW, CH), ctxFino = lienzoFino.getContext('2d', { willReadFrequently: true });
    var finoPrevio = null, finoMedia = 6, candidato = null, sumaPrevia = 0;
    function difMini(a, b) {
      var s = 0;
      for (var k = 0; k < a.length; k++) s += Math.abs(a[k] - b[k]);
      return s / a.length;
    }
    function miraFotograma(frame, t) {
      try {
        ctxMed.drawImage(frame, 0, 0, frame.displayWidth, frame.displayHeight, 0, 0, MW, MH);
        ctxFino.drawImage(lienzoMed, 0, 0, MW, MH, 0, 0, CW, CH);
        var d = ctxFino.getImageData(0, 0, CW, CH).data;
      } catch (e) { return false; }
      var g = new Float32Array(CW * CH), media = 0;
      for (var p = 0; p < CW * CH; p++) { g[p] = d[p * 4] * 0.299 + d[p * 4 + 1] * 0.587 + d[p * 4 + 2] * 0.114; media += g[p]; }
      media /= g.length;
      for (var q = 0; q < g.length; q++) g[q] -= media;
      var confirmado = false;
      /* un salto solo es corte si, 0,25 s después, la imagen sigue siendo OTRA:
         un flash, una luz de concierto o alguien que pasa por delante vuelven a la
         misma toma y NO parten el plano */
      var suma = finoPrevio ? difMini(g, finoPrevio) : 0;
      /* un movimiento rápido de cámara (barrido) da varios fotogramas seguidos con salto;
         un corte da UN salto y la imagen nueva queda quieta: si el fotograma siguiente
         al salto también se mueve mucho, no era un corte */
      if (candidato && candidato.siguiente == null) {
        candidato.siguiente = suma;
        if (suma > Math.max(10, candidato.salto * 0.4)) candidato = null;
      }
      if (candidato && t >= candidato.t + 0.25) {
        if (difMini(g, candidato.antes) >= 20) { an.cortesFinos.push(candidato.t); confirmado = true; }
        candidato = null;
      }
      if (finoPrevio) {
        /* salto grande, muy por encima del movimiento normal, y sin movimiento justo antes */
        if (!candidato && suma > 24 && suma > finoMedia * 3 && sumaPrevia < Math.max(10, suma * 0.4))
          candidato = { t: t, antes: finoPrevio, salto: suma, siguiente: null };
        finoMedia = finoMedia * 0.85 + Math.min(suma, 40) * 0.15;
      }
      sumaPrevia = suma;
      finoPrevio = g;
      return confirmado;
    }

    /* lienzos para el detector de letras (reutilizados) */
    var poolT = [], mapaT = null;
    function tomaT() { return poolT.pop() || lienzoDOM(TW, TH); }
    function dejaT(c) { if (c && poolT.length < 32) poolT.push(c); }
    function pintaT(fuenteDibujo, w, h) {
      if (!mapaT) {
        var k = Math.min(TW / w, TH / h), dw = w * k, dh = h * k;
        mapaT = { dw: dw, dh: dh, ox: (TW - dw) / 2, oy: (TH - dh) / 2 };
      }
      var c = tomaT(), x = c.getContext('2d');
      x.fillStyle = '#000'; x.fillRect(0, 0, TW, TH);
      x.drawImage(fuenteDibujo, 0, 0, w, h, mapaT.ox, mapaT.oy, mapaT.dw, mapaT.dh);
      return c;
    }
    var hayTexto = !!E.textoListo, arVid = sw / sh, firmaPrevia = '';
    var subs = [], subPaso = paso / 4;   // fotogramas intermedios para afinar dónde empiezan/acaban las letras

    var cola = [];   // muestras pendientes de analizar
    var analizando = (async function () {
      while (true) {
        if (!cola.length) { await esperar(15); if (colaCerrada && !cola.length) return; continue; }
        var it = cola.shift();
        if (it === null) return;
        var r = { caras: [], nCaras: 0, maxArea: 0, maxPersonH: 0, maxCaballo: 0 };
        /* la firma de cada cara se saca de la imagen GRANDE (más detalle = se le reconoce mejor) */
        try { r = await analizarLienzo(it.lienzo, it.grande); } catch (e) {}
        if (it.grande && (!r.nCaras || r.maxArea < 0.006 || r.caras.length < Math.min(r.nCaras, 2))) {
          /* sin caras, o solo caras pequeñas (él lejos en un escenario, un plano general):
             se vuelve a mirar la imagen grande con el detector a más resolución */
          var r2 = null;
          try { r2 = await analizarLienzo(it.grande, null, 736); } catch (e) { r2 = null; }
          if (r2 && (r2.caras.length > r.caras.length || (!r.nCaras && r2.nCaras))) {
            if (r.nCaras > r2.nCaras) r2.nCaras = r.nCaras;       // el recuento de público no baja
            r = r2;
          }
        }
        if (it.grande && !r.caras.length) {
          /* ni así hay una cara firmada: mosaico a más resolución (planos generales) */
          var r3 = null;
          try { r3 = await analizarMosaico(it.grande); } catch (e) { r3 = null; }
          if (r3 && r3.caras.length) { if (r.nCaras > r3.nCaras) r3.nCaras = r.nCaras; r = r3; }
        }
        /* letras: en cada muestra; y si cambian respecto a la anterior, también en los
           fotogramas intermedios, para cortar justo donde empiezan y acaban */
        var textos = [];
        if (hayTexto && it.lt) {
          try { textos = await detectarTexto(it.lt, mapaT); } catch (e) { textos = []; }
          var firma = L.firmaLetras(textos, arVid);
          if (firma !== firmaPrevia && it.subs && it.subs.length) {
            for (var si = 0; si < it.subs.length; si++) {
              try { an.subTextos.push({ t: it.subs[si].t, cajas: await detectarTexto(it.subs[si].lienzo, mapaT) }); } catch (e) {}
            }
          }
          firmaPrevia = firma;
        }
        dejaT(it.lt);
        (it.subs || []).forEach(function (s) { dejaT(s.lienzo); });
        an.muestras.push({ t: it.t, caras: r.caras, nCaras: r.nCaras, maxArea: r.maxArea, maxPersonH: r.maxPersonH || 0, maxCaballo: r.maxCaballo || 0, corte: it.corte,
          mini: it.mini, textos: textos });
        if (alAvanzar) alAvanzar(Math.min(1, it.t / Math.max(1, fuente.duracion)));
      }
    })();
    var colaCerrada = false;
    var strideStats = Math.max(1, Math.floor((fuente.duracion / paso) / 240));
    var iMuestra = 0;

    async function captura(fuenteDibujo, w, h, t) {
      ctxA.drawImage(fuenteDibujo, 0, 0, w, h, 0, 0, AW, AH);
      var hc = huboCorte();
      var corte = iMuestra > 0 && hc.corte;      // cambio grande entre muestras (se decide luego qué era)
      var l = lienzoDOM(AW, AH);
      l.getContext('2d').drawImage(lienzoA, 0, 0);
      var grande = poolG[iPool++ % poolG.length];
      grande.getContext('2d').drawImage(fuenteDibujo, 0, 0, w, h, 0, 0, GW, GH);
      if (iMuestra % strideStats === 0) acumulaStats(an, fuenteDibujo, w, h, t / Math.max(1, fuente.duracion));
      bordesPlano(an, fuenteDibujo, w, h, corte);
      iMuestra++;
      var lt = hayTexto ? pintaT(fuenteDibujo, w, h) : null;
      var misSubs = [];
      while (subs.length && subs[0].t < t) misSubs.push(subs.shift());
      cola.push({ t: t, lienzo: l, corte: corte, mini: hc.mini, grande: grande, lt: lt, subs: misSubs });
      while (cola.length > 4) await esperar(20);
    }

    if (fuente.tipo === 'webcodecs') {
      var proxima = paso / 2, proximaSub = 0;
      var pendiente = [];
      var dec = new VideoDecoder({
        output: function (frame) {
          var t = frame.timestamp / 1000000;
          /* plano nuevo: muestra a los 0,15 s (ya fuera de un posible fundido) */
          if (miraFotograma(frame, t)) proxima = Math.min(proxima, t);
          if (t >= proxima) {
            proxima = t + paso;
            proximaSub = t + subPaso;
            pendiente.push({ frame: frame, t: t });
          } else {
            if (hayTexto && t >= proximaSub && t < proxima - subPaso * 0.5) {
              proximaSub = t + subPaso;
              try { subs.push({ t: t, lienzo: pintaT(frame, frame.displayWidth, frame.displayHeight) }); } catch (e) {}
            }
            frame.close();
          }
        },
        error: function () {}
      });
      dec.configure(fuente.cfg);
      var m = fuente.muestras;
      for (var i = 0; i < m.length && !E.cancelar; i++) {
        var s = m[i];
        if (i === 0 && !s.is_sync) continue;
        dec.decode(new EncodedVideoChunk({
          type: s.is_sync ? 'key' : 'delta',
          timestamp: Math.round((s.cts / s.timescale) * 1000000),
          duration: Math.round((s.duration / s.timescale) * 1000000),
          data: s.data
        }));
        while (pendiente.length) {
          var pf = pendiente.shift();
          await captura(pf.frame, pf.frame.displayWidth, pf.frame.displayHeight, pf.t);
          pf.frame.close();
        }
        if (dec.decodeQueueSize > 12) await colaBaja(dec, 'decodeQueueSize', 6);
      }
      try { await conLimite(dec.flush(), 30000, 'decodificador colgado'); } catch (e) {}
      while (pendiente.length) {
        var pf2 = pendiente.shift();
        await captura(pf2.frame, pf2.frame.displayWidth, pf2.frame.displayHeight, pf2.t);
        pf2.frame.close();
      }
      try { dec.close(); } catch (e) {}
    } else {
      /* motor lento: saltos de fotograma en fotograma de muestreo */
      var v = fuente.video;
      for (var t2 = paso / 2; t2 < fuente.duracion - 0.05 && !E.cancelar; t2 += paso) {
        v.currentTime = t2;
        try { await conLimite(una(v, 'seeked'), 5000, 'seek'); } catch (e) { break; }
        await captura(v, v.videoWidth, v.videoHeight, t2);
      }
    }
    colaCerrada = true;
    cola.push(null);
    await analizando;
    an.muestras.sort(function (a, b) { return a.t - b.t; });

    var res = {
      muestras: an.muestras, stats: an, sw: sw, sh: sh,
      duracion: fuente.duracion, lento: lento
    };
    fuente.cerrar();
    return res;
  }

  /* ================= identidad y plan ================= */
  function cajaTipica(analisis, refs, umbral, holguraX, holguraY) {
    var xs0 = [], ys0 = [], xs1 = [], ys1 = [];
    analisis.muestras.forEach(function (mu) {
      mu.caras.forEach(function (c) {
        if (L.puntuacion(c.d, refs) <= umbral) {
          xs0.push(c.caja[0]); ys0.push(c.caja[1]); xs1.push(c.caja[2]); ys1.push(c.caja[3]);
        }
      });
    });
    if (xs0.length < 2) return null;
    function med(a) { a = a.slice().sort(function (x, y) { return x - y; }); return a[Math.floor(a.length / 2)]; }
    if (holguraX == null) holguraX = 0.10;
    if (holguraY == null) holguraY = 0.12;
    return {
      x0: Math.max(0, med(xs0) - holguraX), y0: Math.max(0, med(ys0) - holguraY),
      x1: Math.min(1, med(xs1) + holguraX), y1: Math.min(1, med(ys1) + holguraY * 2)
    };
  }

  /* ================= FASE 2: montaje ================= */
  var CAIDO = 'CODIFICADOR_CAIDO';
  async function generarTodo(planes, destino, alAvanzar, porProcesador) {
    var cfgEnc = await configEncoder(SALIDA_W, SALIDA_H, FPS, porProcesador);
    if (!cfgEnc) throw new Error('este navegador no puede codificar 1080p');

    var target, muxer;
    if (destino && destino.writable) {
      target = new Mp4Muxer.StreamTarget({
        chunked: true,
        onData: function (data, position) {
          /* copia propia: el muxer reutiliza su memoria */
          destino.pendientes.push(destino.writable.write({ type: 'write', data: new Uint8Array(data), position: position }));
        }
      });
      muxer = new Mp4Muxer.Muxer({
        target: target,
        video: { codec: familiaCodec(cfgEnc.codec), width: SALIDA_W, height: SALIDA_H, frameRate: FPS },
        fastStart: false, firstTimestampBehavior: 'offset'
      });
    } else {
      target = new Mp4Muxer.ArrayBufferTarget();
      muxer = new Mp4Muxer.Muxer({
        target: target,
        video: { codec: familiaCodec(cfgEnc.codec), width: SALIDA_W, height: SALIDA_H, frameRate: FPS },
        fastStart: 'in-memory', firstTimestampBehavior: 'offset'
      });
    }
    var falloEnc = null;
    var enc = new VideoEncoder({
      output: function (ch, meta) { try { muxer.addVideoChunk(ch, meta); } catch (e) { falloEnc = e; } },
      error: function (e) { falloEnc = e; }
    });
    enc.configure(cfgEnc);

    var lienzo = lienzoNuevo(SALIDA_W, SALIDA_H);
    var ctx = lienzo.getContext('2d', { alpha: false });
    ctx.imageSmoothingQuality = 'high';
    /* lienzo intermedio del mismo tamaño que la salida: lo usamos para fuentes de
       baja calidad en dos pasos (upscale limpio + enfoque fuerte) sin repintar
       el buffer principal más de la cuenta. */
    var lienzoMedio = lienzoNuevo(SALIDA_W, SALIDA_H);
    var ctxMedio = lienzoMedio.getContext('2d', { alpha: false });
    ctxMedio.imageSmoothingQuality = 'high';

    var totalKept = 0;
    planes.forEach(function (p) { totalKept += L.duracionSegmentos(p.segmentos); });
    var hechoSeg = 0, base = 0, nFrames = 0;
    var control = { ultimo: Date.now() };

    /* SALIDA A 30 fps EXACTOS: cada fotograma de salida ocupa su casilla (0, 1/30, 2/30…).
       Nunca dos fotogramas con la misma marca de tiempo (eso congela el vídeo en muchos
       reproductores): si la fuente va a 60 fps se salta uno de cada dos; si va a 24/25 fps
       o le falta alguno, se repite la imagen anterior para no dejar huecos. */
    var slotIni = 0, hayImagen = false, ultimoBmp = null;
    var durFr = Math.round(1000000 / FPS);
    function emitir(clave) {
      var ts = Math.round(nFrames * 1000000 / FPS);
      var vf = new VideoFrame(ultimoBmp || lienzo, { timestamp: ts, duration: durFr });
      enc.encode(vf, { keyFrame: !!clave });
      vf.close();
      nFrames++;
      control.ultimo = Date.now();
    }
    function meter(fuenteDibujo, rec, tRel, esClave) {
      /* si el codificador se ha caído, se para TODO al momento (y se repite por procesador) */
      if (falloEnc || enc.state === 'closed') throw new Error(CAIDO);
      if (window.ESCENAS_ROMPER && !porProcesador && nFrames === window.ESCENAS_ROMPER) { enc.close(); throw new Error(CAIDO); }   // solo pruebas
      if (esClave) { slotIni = nFrames - Math.round(tRel * FPS); hayImagen = false; }
      var s = slotIni + Math.round(tRel * FPS);
      if (s < nFrames) return;                                    // fuente a más de 30 fps
      if (s - nFrames > FPS) { slotIni -= (s - nFrames); s = nFrames; }   // hueco raro: no se rellena con imagen fija
      while (hayImagen && nFrames < s) emitir(nFrames % 90 === 0);     // fuente a menos de 30 fps
      /* === MEJORA DE CALIDAD EN DOS PASOS ===
         Para fuentes de baja resolución (DVD, VHS, YouTube 480p...) hacemos:
           1) upscale "limpio" al lienzo intermedio con interpolación de alta calidad
           2) copia al lienzo final con máscara de enfoque + micro-contraste
         Esto da muchísimo mejor resultado que un drawImage único con filter. */
      var ratio = rec.w / SALIDA_W;                                   // 1.0 = calidad nativa, <1 = upscale
      if (ratio >= 0.85) {
        /* fuente cercana o superior a 1080p: dibujo directo, sin filtros */
        ctx.filter = 'none';
        ctx.drawImage(fuenteDibujo, rec.x, rec.y, rec.w, rec.h, 0, 0, SALIDA_W, SALIDA_H);
      } else {
        /* paso 1: upscale limpio en el intermedio */
        ctxMedio.filter = 'none';
        ctxMedio.drawImage(fuenteDibujo, rec.x, rec.y, rec.w, rec.h, 0, 0, SALIDA_W, SALIDA_H);
        /* paso 2: copia al final con filtro de nitidez y micro-contraste.
           Elegimos el filtro según cuánto estamos "estirando": */
        var filtro;
        if (ratio < 0.5) filtro = 'url(#clip-sharpen-max) contrast(1.10) saturate(1.08)';
        else filtro = 'url(#clip-sharpen) contrast(1.06) saturate(1.05)';
        ctx.filter = filtro;
        ctx.drawImage(lienzoMedio, 0, 0, SALIDA_W, SALIDA_H, 0, 0, SALIDA_W, SALIDA_H);
        ctx.filter = 'none';
      }
      if (lienzo.transferToImageBitmap) {
        if (ultimoBmp) ultimoBmp.close();
        ultimoBmp = lienzo.transferToImageBitmap();
      }
      emitir(esClave || nFrames % 90 === 0);
      hayImagen = true;
    }

    var incidencias = [];

    /* --- montaje de los tramos de un vídeo por el motor rápido (WebCodecs) --- */
    async function montarWeb(plan, fuente) {
      var m = fuente.muestras;
      var rec = plan.recorte;
      for (var si = plan.desde; si < plan.segmentos.length && !E.cancelar; si++) {
        var seg = plan.segmentos[si];
        var ini = 0;
        for (var i = 0; i < m.length; i++) {
          var tc = m[i].cts / m[i].timescale;
          if (m[i].is_sync && tc <= seg.t0 + 0.001) ini = i;
          if (tc > seg.t0 + 0.001) break;
        }
        var salida = [];
        var dec = new VideoDecoder({ output: function (frame) { salida.push(frame); }, error: function () {} });
        dec.configure(fuente.cfg);
        var primero = true;
        try {
          for (var j = ini; j < m.length && !E.cancelar; j++) {
            var s = m[j];
            var cts = s.cts / s.timescale;
            if (cts > seg.t1 + 0.4) break;
            dec.decode(new EncodedVideoChunk({
              type: s.is_sync ? 'key' : 'delta',
              timestamp: Math.round(cts * 1000000),
              duration: Math.round((s.duration / s.timescale) * 1000000),
              data: s.data
            }));
            while (salida.length) {
              var fr = salida.shift();
              var tf = fr.timestamp / 1000000;
              if (tf >= seg.t0 - 0.02 && tf < seg.t1) {
                meter(fr, rec, Math.max(0, tf - seg.t0), primero);
                primero = false;
              }
              fr.close();
            }
            if (dec.decodeQueueSize > 10) await colaBaja(dec, 'decodeQueueSize', 5);
            if (enc.encodeQueueSize > 10) await colaBaja(enc, 'encodeQueueSize', 6);
          }
          try { await conLimite(dec.flush(), 30000, 'decodificador colgado'); } catch (e) {}
          while (salida.length) {
            var fr2 = salida.shift();
            var tf2 = fr2.timestamp / 1000000;
            if (tf2 >= seg.t0 - 0.02 && tf2 < seg.t1) { meter(fr2, rec, Math.max(0, tf2 - seg.t0), primero); primero = false; }
            fr2.close();
          }
        } finally {
          salida.forEach(function (f) { try { f.close(); } catch (e) {} });
          try { dec.close(); } catch (e) {}
        }
        if (primero) throw new Error('el motor rápido no ha soltado imagen en este tramo');
        base += seg.t1 - seg.t0;
        hechoSeg += seg.t1 - seg.t0;
        plan.desde = si + 1;
        if (alAvanzar) alAvanzar(hechoSeg / Math.max(1, totalKept));
        if (destino && destino.pendientes && destino.pendientes.length > 30) {
          await Promise.all(destino.pendientes.splice(0));
        }
      }
    }

    /* --- lo mismo por el motor de reserva: reproducir cada tramo capturando --- */
    async function montarLenta(plan, fuente) {
      var v = fuente.video, rec = plan.recorte;
      for (var si = plan.desde; si < plan.segmentos.length && !E.cancelar; si++) {
        var sg = plan.segmentos[si];
        v.currentTime = sg.t0;
        await conLimite(una(v, 'seeked'), 8000, 'seek colgado');
        var primero = true, caida = null, ultimoT = -1;
        /* 1) reproduciendo (rápido) mientras la pestaña esté a la vista */
        if (!document.hidden && v.requestVideoFrameCallback) {
          v.playbackRate = 1.5;
          try { await v.play(); } catch (e) {}
          await new Promise(function (res) {
            var fin = false, ultimoAviso = Date.now();
            function acabar() { if (!fin) { fin = true; clearInterval(vig); res(); } }
            /* si Chrome deja de dar imágenes (pestaña en segundo plano), se sigue por saltos */
            var vig = setInterval(function () { if (document.hidden || Date.now() - ultimoAviso > 1500) acabar(); }, 300);
            function paso2(ahora, meta) {
              if (fin) return;
              ultimoAviso = Date.now();
              var t = (meta && meta.mediaTime != null) ? meta.mediaTime : v.currentTime;
              if (E.cancelar || t >= sg.t1 || v.ended) return acabar();
              if (t > ultimoT + 0.0005 && t >= sg.t0 - 0.05) {
                try { meter(v, rec, Math.max(0, t - sg.t0), primero); }
                catch (e) { caida = e; return acabar(); }
                ultimoT = t; primero = false;
                if (enc.encodeQueueSize > 12 && !v.paused) {
                  v.pause();
                  colaBaja(enc, 'encodeQueueSize', 4).then(function () { ultimoAviso = Date.now(); if (!fin) v.play().catch(function () {}); });
                }
              }
              v.requestVideoFrameCallback(paso2);
            }
            v.requestVideoFrameCallback(paso2);
          });
          try { v.pause(); } catch (e) {}
          if (caida) throw caida;
        }
        /* 2) lo que falte, fotograma a fotograma saltando (funciona aunque no mires la pestaña) */
        var t2 = ultimoT < 0 ? sg.t0 : ultimoT + 1 / FPS;
        for (; t2 < sg.t1 - 0.001 && !E.cancelar; t2 += 1 / FPS) {
          v.currentTime = t2;
          try { await conLimite(una(v, 'seeked'), 8000, 'seek colgado'); } catch (e) { break; }
          meter(v, rec, Math.max(0, t2 - sg.t0), primero);
          primero = false;
          if (enc.encodeQueueSize > 12) await colaBaja(enc, 'encodeQueueSize', 4);
        }
        if (primero) throw new Error('el motor de reserva tampoco ha soltado imagen');
        base += sg.t1 - sg.t0;
        hechoSeg += sg.t1 - sg.t0;
        plan.desde = si + 1;
        if (alAvanzar) alAvanzar(hechoSeg / Math.max(1, totalKept));
      }
    }

    /* vigilante: si un vídeo pasa 90 s sin producir ni un fotograma nuevo, se suelta
       y se reintenta por el otro motor, para que el trabajo NUNCA se quede clavado */
    function conVigia(promesa) {
      return new Promise(function (res, rej) {
        var fin = false;
        var iv = setInterval(function () {
          if (!fin && Date.now() - control.ultimo > 90000) {
            fin = true; clearInterval(iv); rej(new Error('vídeo atascado (90 s sin avance)'));
          }
        }, 5000);
        promesa.then(function (v) { if (!fin) { fin = true; clearInterval(iv); res(v); } },
          function (e) { if (!fin) { fin = true; clearInterval(iv); rej(e); } });
      });
    }

    for (var pi = 0; pi < planes.length && !E.cancelar; pi++) {
      var plan = planes[pi];
      if (!plan.segmentos.length) { plan.item.estadoTxt('0 tramos: el personaje no aparece'); continue; }
      plan.item.estadoTxt('montando…');
      plan.desde = 0;
      control.ultimo = Date.now();
      var errores = [];

      /* 1.º el motor rápido */
      var fuente = null;
      if (!plan.soloLento) {
        try { fuente = await abrirFuente(plan.item.file, plan.segmentos); } catch (e) { fuente = null; }
      }
      if (fuente && fuente.tipo === 'webcodecs') {
        try { await conVigia(montarWeb(plan, fuente)); }
        catch (e) { errores.push(e.message || String(e)); }
        fuente.cerrar();
        if (falloEnc || enc.state === 'closed') break;
      }
      /* 2.º lo que falte, por el motor de reserva: ningún vídeo se abandona sin agotar esto */
      if (plan.desde < plan.segmentos.length && !E.cancelar) {
        control.ultimo = Date.now();
        var lenta = null;
        try { lenta = await abrirFuenteLenta(plan.item.file); } catch (e) { lenta = null; }
        if (lenta) {
          try { await conVigia(montarLenta(plan, lenta)); }
          catch (e) { errores.push(e.message || String(e)); }
          lenta.cerrar();
          if (falloEnc || enc.state === 'closed') break;
        } else errores.push('el navegador no puede reproducir este archivo');
      }

      if (plan.desde >= plan.segmentos.length) {
        plan.item.estadoTxt(plan.resumen + ' · montado');
      } else {
        var faltan = plan.segmentos.length - plan.desde;
        var msg = faltan + ' tramo(s) sin montar (' + (errores[errores.length - 1] || '?') + ')';
        plan.item.estadoTxt(plan.resumen + ' · ' + msg);
        incidencias.push(plan.item.file.name + ': ' + msg);
      }
    }

    var caido = !!falloEnc || enc.state === 'closed';
    if (caido && !porProcesador) {
      /* se repetirá el montaje entero por procesador: este intento se tira */
      try { enc.close(); } catch (e) {}
      var err = new Error(CAIDO); err.caido = true; throw err;
    }
    if (!nFrames) { try { enc.close(); } catch (e) {} throw new Error('no ha salido ni un fotograma'); }
    if (!caido) {
      try { await conLimite(enc.flush(), 30000, 'codificador colgado'); } catch (e) { caido = true; }
      try { enc.close(); } catch (e) {}
    }
    if (caido) {
      /* ni por procesador: se guarda al menos todo lo que ya estaba montado */
      incidencias.push('el codificador se cayó también por procesador: se guarda lo montado hasta ese punto');
    }
    if (ultimoBmp) { try { ultimoBmp.close(); } catch (e) {} ultimoBmp = null; }
    try { muxer.finalize(); } catch (e) { throw new Error('el vídeo no se ha podido cerrar (' + (e.message || e) + ')'); }

    if (destino && destino.writable) {
      await Promise.all(destino.pendientes.splice(0));
      await destino.writable.close();
      return { modo: 'archivo', frames: nFrames, duracion: base, incidencias: incidencias };
    }
    var blob = new Blob([target.buffer], { type: 'video/mp4' });
    E.resultado = blob;
    return { modo: 'memoria', blob: blob, frames: nFrames, duracion: base, incidencias: incidencias };
  }

  /* ================= PLAN: qué tramos se quedan y qué encuadre lleva cada vídeo =================
     (función aparte para poder rehacer el plan sin volver a analizar) */
  function planificarTodo(analisis, refs, o) {
    var umbral = o.umbral, paso = o.paso, hueco = o.hueco, zoomMin = o.zoomMin;
    /* ¿hombre o mujer? se decide con sus caras más seguras */
    var gv = { male: 0, female: 0 };
    analisis.forEach(function (a) { a.muestras.forEach(function (mu) { mu.caras.forEach(function (c) {
      if (c.g && c.gp >= 0.7 && !c.debil && L.puntuacion(c.d, refs) <= 0.45) gv[c.g] = (gv[c.g] || 0) + 1;
    }); }); });
    var totG = gv.male + gv.female;
    E.generoPers = (totG >= 5 && Math.max(gv.male, gv.female) >= totG * 0.75) ? (gv.male > gv.female ? 'male' : 'female') : null;
    /* v10.25: si Diego dio la pista de sexo, MANDA sobre lo autodetectado
       (así el filtro de "otro sexo claro" protege al personaje correcto). */
    if (typeof window !== 'undefined' && window.CC_sexoPista) E.generoPers = window.CC_sexoPista;
    /* parecido de una cara con el personaje: una firma "de rescate" (cara pequeña o borrosa)
       vale un poco menos, y una cara claramente del otro sexo no es él/ella */
    /* el sexo se fía solo de caras bien vistas (de perfil o borrosas se equivoca) */
    function otroSexoClaro(c) {
      return !!(E.generoPers && c.g && c.g !== E.generoPers && c.gp >= (c.debil ? 0.97 : 0.8));
    }
    function parecidoCara(c, ropaPers) {
      var p0 = L.puntuacion(c.d, refs), p = p0;
      if (c.debil) p += 0.04;
      if (otroSexoClaro(c) && p0 > 0.45) return Math.max(p, umbral + 0.15);
      /* de perfil / borrosa: si la cara se le parece "a medias" y lleva SU ropa de este vídeo, es él/ella */
      if (p > umbral && p <= umbral + 0.12 && ropaPers && c.ropa) {
        var sim = 0;
        for (var k = 0; k < 20; k++) sim += Math.min(ropaPers[k], c.ropa[k]);
        if (sim >= 0.8) p = umbral - 0.01;
      }
      return p;
    }
    /* ropa del personaje en cada vídeo: la media de sus caras más seguras */
    function ropaDe(a) {
      var acc = new Float32Array(20), n = 0;
      a.muestras.forEach(function (mu) { mu.caras.forEach(function (c) {
        if (c.ropa && !c.debil && L.puntuacion(c.d, refs) <= 0.45) { for (var k = 0; k < 20; k++) acc[k] += c.ropa[k]; n++; }
      }); });
      if (n < 3) return null;
      for (var k = 0; k < 20; k++) acc[k] /= n;
      return Array.from(acc);
    }

    /* plan por vídeo: tramos + recorte */
    var planes = [];
    var totalKept = 0, totalDur = 0;
    analisis.forEach(function (a) {
      var finos = (a.stats.cortesFinos || []).slice().sort(function (x, y) { return x - y; });
      var ropaPers = ropaDe(a);
      var muestras = a.muestras.map(function (mu, idx) {
        /* cortes: los bruscos (medidos fotograma a fotograma y confirmados) mandan;
           un cambio grande sin salto brusco es "suave" (cámara en movimiento, fundido) */
        var tpv = idx > 0 ? a.muestras[idx - 1].t : -1, fino = null;
        for (var fi = 0; fi < finos.length; fi++) if (finos[fi] > tpv && finos[fi] <= mu.t + 0.001) { fino = finos[fi]; break; }
        var corteM = false, suave = false, tCorte = null;
        if (idx > 0) {
          if (fino != null) { corteM = true; tCorte = fino; }
          else if (mu.corte) { corteM = true; suave = !a.lento; }
        }
        var maxA = mu.maxArea || 0;
        var best = Infinity, bestArea = 0, bestDom = Infinity, hayDom = false, domDebil = false;
        mu.caras.forEach(function (c) {
          var pnt = parecidoCara(c, ropaPers);
          if (pnt < best) { best = pnt; bestArea = c.area || 0; }
          if (c.area >= maxA * 0.6 && c.area >= 0.015) {   // cara grande del plano
            /* una firma "de rescate" (perfil, borrosa) sirve para reconocerle, pero NO es
               prueba de que sea otra persona — salvo que sea claramente del otro sexo */
            var otroSexo = otroSexoClaro(c);
            if (c.debil && !otroSexo && pnt > umbral) { domDebil = true; return; }
            hayDom = true;
            if (pnt < bestDom) bestDom = pnt;
          }
        });
        return { t: mu.t, best: best, bestArea: bestArea, bestDom: bestDom, hayDom: hayDom, domDebil: domDebil,
          ajenoF: hayDom && bestDom >= umbral + 0.14 && best >= umbral + 0.1,   // solo caras claramente ajenas
          nCaras: mu.nCaras || 0, maxArea: maxA, maxPersonH: mu.maxPersonH || 0, maxCaballo: mu.maxCaballo || 0, corte: corteM, suave: suave, tCorte: tCorte, mini: mu.mini };
      });
      /* umbral adaptado a ESTE vídeo: en un concierto (luces duras, perfiles, distancia)
         hasta sus mejores parecidos salen altos; se mide el nivel de las caras grandes
         del vídeo y se sube el listón justo lo necesario (nunca más de 0.08), para no
         partirle sus tomas largas */
      var doms = muestras.filter(function (mu) { return mu.hayDom && isFinite(mu.bestDom) && mu.bestDom < umbral + 0.14; })
        .map(function (mu) { return mu.bestDom; }).sort(function (x, y) { return x - y; });
      var uVid = umbral;
      if (doms.length >= 8) uVid = umbral + Math.min(0.05, Math.max(0, doms[Math.floor(doms.length * 0.2)] - umbral));
      /* v11.6: modo VIDEOS ANTIGUOS — en material borroso (480p o menos) hasta
         el artista real sale con numeros mas altos, asi que el corte de pureza
         se afloja para recuperarlo (el publico, que sale aun mas alto, sigue
         fuera). Lo decide el usuario con el boton; apagado = modo nitido. */
      var _chkAnt = document.getElementById('chk-videos-antiguos');
      var antiguos = !!(_chkAnt && _chkAnt.checked);
      var segs = a.entero
        ? [{ t0: 0, t1: a.duracion }]
        : L.planPorPlanos(muestras, paso, a.duracion, { hueco: hueco, minSeg: 1.0, umbral: uVid, antiguos: antiguos });
      /* LETRAS: donde salgan títulos, rótulos o créditos, se corta */
      var puntosL = a.muestras.map(function (mu) { return { t: mu.t, cajas: mu.textos || [], principal: true, corte: mu.corte, mini: mu.mini }; })
        .concat((a.stats.subTextos || []).map(function (s) { return { t: s.t, cajas: s.cajas, principal: false }; }))
        .sort(function (x, y) { return x.t - y.t; });
      var bordesL = (segs.planos || []).filter(function (pl, k) { return k > 0 && !pl.suave; }).map(function (pl) { return pl.t0; });
      var letras = L.analizarLetras(puntosL, a.duracion, a.sw / a.sh, bordesL);
      var antesLetras = L.duracionSegmentos(segs);
      var sinEl = !!segs.sinEl;
      if (!a.entero) segs = L.restarIntervalos(segs, letras.quitar, 1.0);
      var sinLetras = Math.max(0, antesLetras - L.duracionSegmentos(segs));
      /* para vetar recortes basta la cara justa; para mantenerla en cuadro, con aire */
      var caraJusta = cajaTipica(a, refs, uVid, 0.015, 0.03);
      var cara = cajaTipica(a, refs, uVid);
      /* LOGOS: zoom hasta que desaparezcan */
      var st = mascaraDeLogos(a.stats, letras);
      var insets = L.insetsDeMascara(st.mask, st.W, st.H, caraJusta, null, 0.0015);
      var rec = L.calcularRecorte(a.sw, a.sh, insets, cara, zoomMin, 16 / 9, caraJusta);
      var kept = L.duracionSegmentos(segs);
      totalKept += kept; totalDur += a.duracion;
      var zoomV = Math.max(a.sw / rec.w, a.sh / rec.h);
      var arS = a.sw / a.sh, zAsp = arS < 16 / 9 ? (16 / 9) / arS : arS / (16 / 9);
      var zLogos = zoomV / Math.max(zAsp, 1.05);
      var resumen = (sinEl ? 'no se le reconoce en este vídeo: fuera entero · ' : '') + segs.length + ' tramo(s) · se queda ' + L.escribirDuracion(kept) + ' de ' + L.escribirDuracion(a.duracion) +
        (sinLetras >= 0.5 ? ' · letras fuera: ' + L.escribirDuracion(sinLetras) : '') +
        (zAsp > 1.03 ? ' · encuadre ' + (arS < 16 / 9 ? '4:3 → 16:9' : 'panorámico → 16:9') : '') +
        (zLogos > 1.04 ? ' · zoom ×' + zLogos.toFixed(2) + ' por logos' : '');
      a.item.estadoTxt(resumen);
      planes.push({ item: a.item, segmentos: segs, recorte: rec, resumen: resumen, insets: insets, soloLento: !!a.soloLento, mascara: st, nPlanos: a.stats.nPlanos, cortes: a.muestras.filter(function (m) { return m.corte; }).map(function (m) { return m.t; }),
        planos: segs.planos || null, letras: letras.quitar, sinLetras: sinLetras, zoom: zoomV });
    });

    return { planes: planes, totalKept: totalKept, totalDur: totalDur };
  }

  /* ================= proceso completo ================= */
  var crono = null;
  var cronoT0 = 0;
  function arrancaCrono() {
    cronoT0 = Date.now();
    $('crono').textContent = 'Tiempo: 0s';
    $('eta').textContent = 'Falta aprox.: calculando…';
    crono = setInterval(function () {
      var ms = Date.now() - cronoT0;
      var s = Math.floor(ms / 1000);
      $('crono').textContent = 'Tiempo: ' + L.escribirDuracion(s);
      /* ETA: usa el progreso global de la barra (0-100) para extrapolar */
      var pct = Number($('barra').value) || 0;
      if (pct >= 3 && pct < 100 && ms > 8000) {
        var totalEstim = ms * (100 / pct);
        var falta = Math.max(0, Math.round((totalEstim - ms) / 1000));
        /* redondeo "amable": menos de 1 min → "menos de 1 min";
           menos de 10 min → al medio minuto; más → al minuto */
        var txt;
        if (falta < 60) txt = 'menos de 1 min';
        else if (falta < 600) {
          var m = Math.floor(falta / 60), r = falta % 60;
          txt = m + ' min' + (r >= 30 ? ' 30s' : '');
        } else {
          txt = Math.round(falta / 60) + ' min';
        }
        $('eta').innerHTML = 'Falta aprox.: <b>' + txt + '</b>';
      } else if (pct >= 100) {
        $('eta').textContent = '';
      }
    }, 1000);
  }
  function paraCrono() { clearInterval(crono); crono = null; $('eta').textContent = ''; }

  function estado(a, b) {
    $('estado-a').textContent = a || '';
    $('estado-b').textContent = b || '';
  }

  async function empezar() {
    if (E.trabajando || !E.archivos.length) return;
    E.trabajando = true; E.cancelar = false; E.resultado = null;
    $('btn-empezar').disabled = true;
    $('btn-parar').hidden = false;
    $('zona-resultado').hidden = true;
    $('progreso').hidden = false;
    arrancaCrono();
    arrancarRelojAudio();
    /* el wakeLock se cae cuando la pestaña se esconde; lo volvemos a pedir cada vez que vuelve */
    async function pedirLock() { try { E.wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { E.wakeLock = null; } }
    await pedirLock();
    E.alVolver = function () { if (!E.wakeLock && !document.hidden && E.trabajando) pedirLock(); };
    document.addEventListener('visibilitychange', E.alVolver);

    /* v12.4: el vídeo recortado cae SIEMPRE en Descargas\<carpeta>, la MISMA
       donde van las imágenes. La carpeta la decide la casilla "Nombre de la
       carpeta" (ej. VF1); si está vacía, Descargas\<NOMBRE>_material (como
       antes). Ya no depende del nombre del personaje escrito distinto. */
    var carpetaSalida = window.CLIP_CARPETA;
    try {
      var _baseDesc = await window.ClipCut.carpetaDescargasSistema();
      if (_baseDesc) {
        var _nomCarp = _carpetaMaterialElegida($('nombre').value.trim());
        carpetaSalida = _baseDesc.replace(/[\\/]+$/, '') + '\\' + _nomCarp;
      }
    } catch (e) {}
    var destino = null;
    var nombreArtista = (E.nombreReal || $('nombre').value.trim() || 'recortado').replace(/[<>:"/\\|?*]+/g, '').replace(/\s+/g, '').trim() || 'recortado';
    /* v12.4: nombre del archivo como siempre (<artista>_recortado). El nombre
       final de los clips se pone al final, en el editor. */
    var nombreBase = nombreArtista + '_recortado';
    var nombreSalida = nombreBase + '.mp4';

    /* todo automático: sin menús que elegir */
    var paso = 1.25;         // mira ~1 vez cada 1,25 s: con planos enteros sobra
    var hueco = 3;           // insertos breves CON cara (él lejos, de perfil) que se perdonan dentro de su material
    var zoomMin = 1.05;      // zoom obligatorio fijo: siempre un 5 % más cerca
    var umbral = 0.6;        // y se afina solo, vídeo a vídeo (conciertos, perfiles)
    var r0aviso = '';

    try {
      estado('Cargando el reconocimiento de caras…');
      var motorCaras = await conLimite(cargarModelos(), 60000, 'no se pudo cargar el reconocimiento de caras');
      E.motorCaras = motorCaras;
      /* nota del motor usado para el reconocimiento de caras */
      E.notaMotor = 'Caras por ' + (motorCaras === 'webgl' ? 'tarjeta gráfica' : 'procesador (lento: dime si te sale esto)');
      estado('Cargando el detector de personas (centernet)…');
      try { await conLimite(cargarHuman(), 60000, 'detector de personas lento'); } catch (e) { /* seguimos sin él */ }
      estado('Cargando el detector de letras…');
      E.textoListo = false;
      try { await conLimite(cargarTexto(), 90000, 'detector de letras lento'); E.textoListo = true; }
      catch (e) { E.errorTexto = (e && e.message) || String(e); }

      /* foto de referencia del artista (si hay nombre e internet) */
      var refD = null;
      var nombre = (E.nombreReal || $('nombre').value.trim());
      if (nombre && E.fichaFoto) {
        estado('Buscando una foto de referencia de ' + nombre + '…');
        refD = await firmaDeFoto(E.fichaFoto);
      }

      /* FASE 1: análisis */
      /* reseteamos las barras verdes/amarillas de ejecuciones anteriores */
      E.archivos.forEach(function (it) { if (it.reiniciarProgreso) it.reiniciarProgreso(); });
      var analisis = [];
      for (var i = 0; i < E.archivos.length && !E.cancelar; i++) {
        var item = E.archivos[i];
        item.estadoTxt('analizando…');
        estado('Analizando ' + (i + 1) + ' de ' + E.archivos.length + ': ' + item.file.name,
          E.notaMotor || '');
        try {
          /* TIMEOUT POR VÍDEO: si uno se atasca más de 15 min, se salta y seguimos
             con el resto. Nunca más se queda la pestaña 5 horas sin terminar. */
          var topeMs = Math.max(900000, item.file.size / (1024 * 1024) * 8000);   // mín 15 min, o 8 s por MB
          var itemAct = item;   // captura por el closure (var en bucle)
          var a = await conLimite(analizarVideo(item, paso, function (p) {
            $('barra').value = Math.round(((i + p) / E.archivos.length) * 50);
            if (itemAct.setProgreso) itemAct.setProgreso(p);
          }), topeMs, 'vídeo atascado (' + Math.round(topeMs / 60000) + ' min sin terminar)');
          a.item = item;
          analisis.push(a);
          item.estadoTxt(a.muestras.length + ' muestras' + (a.lento ? ' · motor lento' : ''));
          if (item.marcarListo) item.marcarListo();
        } catch (e) {
          /* ni el motor rápido ni el de reserva han podido analizarlo: entra ENTERO,
             con el zoom mínimo, para que ningún vídeo se quede fuera */
          var lenta0 = null;
          try { lenta0 = await abrirFuenteLenta(item.file); } catch (e2) { lenta0 = null; }
          if (lenta0 && lenta0.duracion > 0) {
            analisis.push({ muestras: [], stats: nuevoAnalisis(lenta0.ancho, lenta0.alto), sw: lenta0.ancho, sh: lenta0.alto,
              duracion: lenta0.duracion, lento: true, entero: true, soloLento: true, item: item });
            item.estadoTxt('no se pudo analizar: entra entero, con el zoom mínimo');
            if (item.marcarListo) item.marcarListo();
            lenta0.cerrar();
          } else {
            item.estadoTxt('ilegible: ' + (e.message || e));
          }
        }
        await ceder();
      }
      if (E.cancelar) throw new Error('parado');
      if (!analisis.length) throw new Error('no he podido analizar ningún vídeo');

      /* identidad del personaje: sus caras en todos los vídeos + la foto de referencia */
      estado('Decidiendo quién es el personaje principal…');
      var todas = [];
      /* v10.25: PISTA DE SEXO OPCIONAL (window.CC_sexoPista = 'male'|'female'|null).
         Si Diego marca Hombre o Mujer, al ELEGIR quién es el personaje
         descartamos las caras CLARAMENTE del otro sexo (alta confianza y cara
         bien vista), para que gane el grupo del personaje correcto cuando un
         co-protagonista del otro sexo domina la película (p.ej. Carlos Riquelme
         con María Félix). Si no hay pista, NO se descarta nada: idéntico a antes. */
      var _pista = (typeof window !== 'undefined' && window.CC_sexoPista) ? window.CC_sexoPista : null;
      analisis.forEach(function (a) {
        a.muestras.forEach(function (mu) {
          mu.caras.forEach(function (c) {
            if (c.debil) return;
            if (_pista && c.g && c.g !== _pista && (c.gp || 0) >= 0.9) return;
            todas.push({ d: c.d, peso: Math.sqrt(c.area) * 10 });
          });
        });
      });
      if (refD) todas.push({ d: refD, peso: 1, ref: true });
      var refs = L.elegirIdentidad(todas, 0.5);
      if (!refs) throw new Error('no he encontrado una cara que se repita: ¿sale el personaje en estos vídeos?');
      E.refs = refs;
      E.analisis = analisis;   // para diagnóstico
      var P = planificarTodo(analisis, refs, { umbral: umbral, paso: paso, hueco: hueco, zoomMin: zoomMin });
      var planes = P.planes, totalKept = P.totalKept, totalDur = P.totalDur;

      /* === RECORTE POR % elegido en cada vídeo ===
         Si el usuario pidió por ejemplo 40%, nos quedamos con los mejores tramos del
         personaje hasta sumar como máximo el 40% de la duración de ese vídeo. */
      planes.forEach(function (plan) {
        var it = plan.item;
        var pct = (it && typeof it.porcentaje === 'number') ? it.porcentaje : 100;
        if (pct >= 100 || !plan.segmentos || !plan.segmentos.length) return;
        var dur = it.duracion || (plan.segmentos.length ? plan.segmentos[plan.segmentos.length - 1].t1 : 0);
        if (!dur) return;
        var objetivo = dur * (pct / 100);
        /* calidad de cada tramo = promedio del "parecido" (menor = mejor) de sus muestras */
        var analisisV = analisis.filter(function (a) { return a.item === it; })[0];
        var muestras = analisisV ? analisisV.muestras : null;
        function calidadDe(seg) {
          if (!muestras || !muestras.length) return 0.5;
          var s = 0, n = 0;
          muestras.forEach(function (mu) {
            if (mu.t < seg.t0 || mu.t > seg.t1) return;
            var best = Infinity;
            (mu.caras || []).forEach(function (c) {
              var p = L.puntuacion(c.d, refs);
              if (p < best) best = p;
            });
            if (isFinite(best)) { s += best; n++; }
          });
          return n ? s / n : 1.0;
        }
        var copia = plan.segmentos.map(function (s, i) {
          return { i: i, t0: s.t0, t1: s.t1, dur: s.t1 - s.t0, q: calidadDe(s) };
        });
        /* ordenamos por calidad ascendente (mejor primero) */
        copia.sort(function (a, b) { return a.q - b.q; });
        var acumulado = 0, elegidos = [];
        /* REGLA ESTRICTA: si pide 30%, saldrá 30% exacto siempre que haya al
           menos ese material con el personaje. Cortamos el último tramo a la
           duración justa que falte, incluso si son décimas de segundo. */
        for (var k = 0; k < copia.length && acumulado < objetivo - 0.05; k++) {
          var s = copia[k];
          var falta = objetivo - acumulado;
          if (s.dur <= falta) {
            elegidos.push(s); acumulado += s.dur;
          } else {
            /* el tramo sobra: lo cortamos al tamaño justo */
            elegidos.push({ i: s.i, t0: s.t0, t1: s.t0 + falta });
            acumulado = objetivo;
            break;
          }
        }
        if (!elegidos.length) elegidos.push(copia[0]);
        /* volvemos a orden cronológico */
        elegidos.sort(function (a, b) { return a.t0 - b.t0; });
        var antes = plan.segmentos.reduce(function (a, s) { return a + (s.t1 - s.t0); }, 0);
        plan.segmentos = elegidos.map(function (s) { return { t0: s.t0, t1: s.t1 }; });
        var despues = plan.segmentos.reduce(function (a, s) { return a + (s.t1 - s.t0); }, 0);
        /* recalcular totales globales */
        totalKept += (despues - antes);
        if (plan.resumen) {
          plan.resumen += ' · recortado al ' + pct + '%: ' + L.escribirDuracion(despues);
          if (it.estadoTxt) it.estadoTxt(plan.resumen);
        }
      });
      E.planes = planes;
      var totalLetras = 0;
      planes.forEach(function (p) { totalLetras += p.sinLetras || 0; });
      if (totalKept < 1) throw new Error('el personaje no aparece (reconocible) en ningún tramo');

      /* FASE 2: montaje */
      estado('Montando el vídeo final (' + L.escribirDuracion(totalKept) + ')…',
        'Se ha descartado ' + L.escribirDuracion(totalDur - totalKept) + ' de material sin el personaje.');
      if (!E.textoListo) r0aviso = ' ATENCIÓN — el detector de letras no ha cargado (' + (E.errorTexto || '?') + '): esta vez no se han cortado las letras.';
      /* el análisis ya acabó: se libera la tarjeta gráfica (redes de caras y letras) para
         que el codificador de vídeo tenga toda la memoria */
      liberarGPU();
      var porProcesador = false;
      function avance(p) {
        $('barra').value = 50 + Math.round(p * 50);
        estado('Montando el vídeo final' + (porProcesador ? ' (por procesador)' : '') + '… ' + Math.round(p * 100) + ' %',
          'Se ha descartado ' + L.escribirDuracion(totalDur - totalKept) + ' de material sin el personaje.');
      }
      var r;
      try {
        r = await generarTodo(planes, destino, avance, false);
      } catch (e1) {
        if (!(e1 && (e1.caido || e1.message === CAIDO)) || E.cancelar) throw e1;
        /* el codificador de la tarjeta gráfica se cayó a mitad: se repite el montaje
           entero por procesador (el análisis no se repite) */
        porProcesador = true;
        planes.forEach(function (p) { p.desde = 0; });
        estado('El codificador de la tarjeta gráfica se ha caído: repito el montaje por procesador…');
        r = await generarTodo(planes, destino, avance, true);
        r.porProcesador = true;
        r0aviso += ' (El codificador de la tarjeta gráfica falló; se montó por procesador, sin perder nada.)';
      }
      $('barra').value = 100;

      $('zona-resultado').hidden = false;
      $('res-titulo').textContent = E.cancelar ? 'Parado (guardado lo hecho)' : 'Listo';
      $('res-texto').textContent = 'Vídeo final de ' + L.escribirDuracion(r.duracion) + ' a 1080p, sin sonido. ' +
        'Material descartado: ' + L.escribirDuracion(Math.max(0, totalDur - r.duracion)) + '.' +
        (totalLetras >= 0.5 ? ' Cortado por letras: ' + L.escribirDuracion(totalLetras) + '.' : '') +
        (r.incidencias && r.incidencias.length ? ' ATENCIÓN — ' + r.incidencias.join(' · ') : '') + r0aviso;
      if (r.modo === 'memoria') {
        /* ClipCut: guardamos directo a la carpeta elegida */
        var mp4 = new Uint8Array(await r.blob.arrayBuffer());
        var g = await window.ClipCut.guardarMp4({ bytes: mp4, carpeta: carpetaSalida, nombreBase: nombreBase });
        if (g.cancelado) {
          $('res-titulo').textContent = 'Cancelado al guardar';
          $('res-texto').textContent = 'No se guardó ningún archivo. El vídeo montado se perdió.';
        } else {
          $('res-texto').innerHTML = '';
          var linea1 = document.createElement('div');
          linea1.textContent = 'Vídeo final de ' + L.escribirDuracion(r.duracion) + ' a 1080p, sin sonido. ' +
            'Material descartado: ' + L.escribirDuracion(Math.max(0, totalDur - r.duracion)) + '.' +
            (totalLetras >= 0.5 ? ' Cortado por letras: ' + L.escribirDuracion(totalLetras) + '.' : '') +
            (r.incidencias && r.incidencias.length ? ' ATENCIÓN — ' + r.incidencias.join(' · ') : '') + r0aviso;
          var linea2 = document.createElement('div');
          linea2.style.marginTop = '8px';
          linea2.innerHTML = '📁 Guardado en <b>' + g.ruta.replace(/</g, '&lt;') + '</b> (' +
            Math.round(r.blob.size / 1048576) + ' MB)';
          $('res-texto').appendChild(linea1);
          $('res-texto').appendChild(linea2);
          var ab = document.getElementById('abrir-carpeta');
          if (ab) { ab.hidden = false; ab.dataset.ruta = g.ruta; }
        }
      } else {
        $('res-descarga') && ($('res-descarga').hidden = true);
        $('res-texto').textContent += ' Guardado en el archivo que elegiste.';
      }
      estado('', '');
    } catch (e) {
      if (destino && destino.writable) { try { await destino.writable.close(); } catch (e2) {} }
      $('zona-resultado').hidden = false;
      $('res-titulo').textContent = 'No he podido terminar';
      $('res-texto').textContent = (e && e.message) ? e.message : String(e);
      $('res-descarga').hidden = true;
    } finally {
      paraCrono();
      pararRelojAudio();
      if (E.alVolver) { document.removeEventListener('visibilitychange', E.alVolver); E.alVolver = null; }
      if (E.wakeLock) { try { E.wakeLock.release(); } catch (e) {} E.wakeLock = null; }
      E.trabajando = false;
      $('btn-empezar').disabled = !E.archivos.length || !!window.__ccDescargaActiva;
      $('btn-parar').hidden = true;
      E.fin = true;
    }
  }

  /* ================= UI ================= */
  function fmtMinSeg(seg) {
    if (!isFinite(seg) || seg <= 0) return '—';
    seg = Math.round(seg);
    var m = Math.floor(seg / 60), s = seg % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }
  function pintaLista() {
    var ul = $('lista');
    ul.innerHTML = '';
    E.archivos.forEach(function (item, idx) {
      if (item.porcentaje == null) item.porcentaje = 100;
      var li = document.createElement('li');
      var nom = document.createElement('span');
      nom.className = 'nom';
      nom.textContent = item.file.name + ' · ' + Math.round(item.file.size / 1048576) + ' MB';
      var dur = document.createElement('span');
      dur.className = 'dur';
      dur.textContent = item.duracion != null ? fmtMinSeg(item.duracion) : '…';
      item.durTxt = function (d) { item.duracion = d; dur.textContent = fmtMinSeg(d); };
      /* input del % a usar + previsualización de cuánto saldrá */
      var pctWrap = document.createElement('span');
      pctWrap.className = 'pct-wrap';
      var pctLab = document.createElement('small'); pctLab.textContent = 'Usar';
      var pctInp = document.createElement('input');
      pctInp.type = 'number'; pctInp.min = '5'; pctInp.max = '100'; pctInp.step = '5';
      pctInp.value = String(item.porcentaje);
      pctInp.title = 'Qué % del vídeo quieres usar como máximo. 100 = todo el que salga el personaje. Menos = la app elige las mejores partes del personaje hasta sumar ese %.';
      pctInp.addEventListener('change', function () {
        var v = parseInt(pctInp.value, 10);
        if (!isFinite(v) || v < 5) v = 5;
        if (v > 100) v = 100;
        pctInp.value = String(v);
        item.porcentaje = v;
        pintaUsados();
      });
      var pctSuf = document.createElement('small'); pctSuf.textContent = '%';
      var usados = document.createElement('small'); usados.className = 'usados';
      function pintaUsados() {
        if (item.duracion != null && item.porcentaje < 100) {
          usados.textContent = '→ máx ' + fmtMinSeg(item.duracion * item.porcentaje / 100);
        } else usados.textContent = '';
      }
      pintaUsados();
      pctWrap.appendChild(pctLab); pctWrap.appendChild(pctInp); pctWrap.appendChild(pctSuf); pctWrap.appendChild(usados);
      var est = document.createElement('span');
      est.className = 'est';
      est.textContent = item.estado || '';
      item.estadoTxt = function (t) { item.estado = t; est.textContent = t; };
      var check = document.createElement('span');
      check.className = 'check';
      check.textContent = '✓';
      check.title = 'Analizado';
      var quita = document.createElement('button');
      quita.className = 'quitar';
      quita.textContent = '×'; quita.title = 'Quitar';
      quita.onclick = function () { if (!E.trabajando) { E.archivos.splice(idx, 1); pintaLista(); } };
      var barraItem = document.createElement('div');
      barraItem.className = 'barra-item';
      li.appendChild(nom); li.appendChild(dur); li.appendChild(pctWrap); li.appendChild(est); li.appendChild(check); li.appendChild(quita);
      li.appendChild(barraItem);
      /* API de progreso visual por fila */
      item.setProgreso = function (p) {
        if (item.listo) return;
        var w = Math.max(0, Math.min(1, p)) * 100;
        barraItem.style.width = w.toFixed(1) + '%';
      };
      item.marcarListo = function () {
        item.listo = true;
        li.classList.add('listo');
      };
      item.reiniciarProgreso = function () {
        item.listo = false;
        li.classList.remove('listo');
        barraItem.style.width = '0%';
      };
      if (item.listo) li.classList.add('listo');
      ul.appendChild(li);
    });
    $('btn-empezar').disabled = E.trabajando || !E.archivos.length || !!window.__ccDescargaActiva;
    $('resumen-carga').textContent = E.archivos.length
      ? E.archivos.length + ' vídeo(s) cargado(s)' : '';
  }
  /* Lee la duración REAL del vídeo cargándolo en un elemento oculto */
  function leerDuracion(f, cb) {
    try {
      var v = document.createElement('video');
      v.preload = 'metadata'; v.muted = true;
      var url = URL.createObjectURL(f);
      var limpio = false;
      function fin(d) { if (limpio) return; limpio = true; try { URL.revokeObjectURL(url); } catch (e) {} cb(d); }
      v.onloadedmetadata = function () { fin(isFinite(v.duration) ? v.duration : null); };
      v.onerror = function () { fin(null); };
      setTimeout(function () { fin(null); }, 15000);
      v.src = url;
    } catch (e) { cb(null); }
  }
  /* ======= DESCARGADOR DE IMÁGENES (v3.1) =======
     Añade: filtro de texto, dedup por pHash, barra amarilla/verde, auto-open. */
  var _imgEstado = { buscando: false, carpetaFinal: null, enlazado: false, hashes: [] };
  function _imgSetProgreso(pct, verde) {
    var wrap = document.getElementById('img-barra-wrap');
    var fill = document.getElementById('img-barra-fill');
    if (!wrap || !fill) return;
    wrap.style.display = 'block';
    fill.style.width = Math.max(0, Math.min(100, pct)) + '%';
    fill.style.background = verde ? 'var(--ok)' : '#e8c74a';
  }
  function _imgResetProgreso() {
    var wrap = document.getElementById('img-barra-wrap');
    var fill = document.getElementById('img-barra-fill');
    if (wrap) wrap.style.display = 'none';
    if (fill) { fill.style.width = '0%'; fill.style.background = '#e8c74a'; }
  }
  /* pHash 8x8: reduce a 8x8 grises, bits = píxel > mediana */
  function _imgPHash(lz) {
    try {
      var tmp = (typeof OffscreenCanvas !== 'undefined') ? new OffscreenCanvas(8, 8) : (function () { var c = document.createElement('canvas'); c.width = 8; c.height = 8; return c; })();
      var cx = tmp.getContext('2d', { alpha: false });
      cx.drawImage(lz, 0, 0, lz.width, lz.height, 0, 0, 8, 8);
      var d = cx.getImageData(0, 0, 8, 8).data;
      var vals = new Array(64);
      for (var i = 0; i < 64; i++) {
        vals[i] = d[i * 4] * 0.299 + d[i * 4 + 1] * 0.587 + d[i * 4 + 2] * 0.114;
      }
      var ord = vals.slice().sort(function (a, b) { return a - b; });
      var median = (ord[31] + ord[32]) / 2;
      var h = new Uint8Array(8);
      for (var j = 0; j < 64; j++) if (vals[j] > median) h[j >> 3] |= (1 << (j & 7));
      return h;
    } catch (e) { return null; }
  }
  function _imgHamming(a, b) {
    var d = 0;
    for (var i = 0; i < a.length; i++) {
      var x = a[i] ^ b[i];
      while (x) { d += x & 1; x >>= 1; }
    }
    return d;
  }
  function _imgEsDuplicado(h) {
    if (!h) return false;
    for (var i = 0; i < _imgEstado.hashes.length; i++) {
      if (_imgHamming(h, _imgEstado.hashes[i]) <= 6) return true;   // umbral conservador
    }
    return false;
  }
  /* Prepara un lienzo 512x288 (lo que espera el detector de texto)
     centrando la imagen con letterbox gris, para no distorsionar texto */
  function _imgPreparaParaOCR(lz) {
    var TW = 512, TH = 288;
    var out = (typeof OffscreenCanvas !== 'undefined') ? new OffscreenCanvas(TW, TH) : (function () { var c = document.createElement('canvas'); c.width = TW; c.height = TH; return c; })();
    var cx = out.getContext('2d', { alpha: false });
    cx.fillStyle = '#808080'; cx.fillRect(0, 0, TW, TH);
    var sr = lz.width / lz.height, dr = TW / TH;
    var dw, dh, dx, dy;
    if (sr > dr) { dw = TW; dh = TW / sr; dx = 0; dy = (TH - dh) / 2; }
    else { dh = TH; dw = TH * sr; dy = 0; dx = (TW - dw) / 2; }
    cx.drawImage(lz, 0, 0, lz.width, lz.height, dx, dy, dw, dh);
    return out;
  }
  async function _imgTieneMuchoTexto(lz) {
    try {
      if (!E.textoListo) return false;    // sin OCR cargado no podemos juzgar
      var lzT = _imgPreparaParaOCR(lz);
      var cajas = await detectarTexto(lzT, null);
      if (!cajas || !cajas.length) return false;
      var areaTotal = 0, areaMax = 0, grandes = 0;
      for (var i = 0; i < cajas.length; i++) {
        var w = Math.max(0, cajas[i].x1 - cajas[i].x0);
        var h = Math.max(0, cajas[i].y1 - cajas[i].y0);
        var a = w * h;
        areaTotal += a;
        if (a > areaMax) areaMax = a;
        if (w > 0.15 || h > 0.05) grandes++;    // cajas visualmente "notorias"
      }
      /* reglas endurecidas (v3.2): cualquiera descarta la imagen */
      if (areaTotal > 0.015) return true;        // >1.5% total con texto
      if (areaMax > 0.010) return true;           // una caja sola grande (título, logo)
      if (grandes >= 2) return true;              // dos o más cajas visibles
      if (cajas.length >= 4) return true;         // montón de cajas (póster, anuncio)
      return false;
    } catch (e) { return false; }
  }
  async function _imgLienzoDeImagen(ruta) {
    var bytes;
    try { bytes = await window.ClipCut.leerArchivoBytes(ruta); } catch (e) { return null; }
    if (!bytes) return null;
    var bl = new Blob([bytes]);
    var bmp;
    try { bmp = await createImageBitmap(bl); } catch (e) { return null; }
    var lz = (typeof OffscreenCanvas !== 'undefined') ? new OffscreenCanvas(bmp.width, bmp.height) : (function () { var c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height; return c; })();
    var cx = lz.getContext('2d', { alpha: false });
    cx.drawImage(bmp, 0, 0);
    bmp.close();
    return lz;
  }
  async function _imgEvaluar(ruta) {
    var lz = await _imgLienzoDeImagen(ruta);
    if (!lz) return { ok: false, motivo: 'ilegible' };
    /* 1) duplicado por pHash (rapidísimo, 1-2 ms) → rechazo instantáneo */
    var hash = _imgPHash(lz);
    if (_imgEsDuplicado(hash)) return { ok: false, motivo: 'duplicada' };
    /* 2) texto / marcas de agua (OCR) → rechazo rápido antes de las redes pesadas */
    try {
      if (await _imgTieneMuchoTexto(lz)) return { ok: false, motivo: 'mucho texto' };
    } catch (e) {}
    /* 3) persona o cara presente (face-api + CenterNet) */
    var ok = false, score = 1.0;
    try {
      var fa = await analizarLienzo(lz, lz, 416);
      if (fa && fa.maxArea >= 0.015) ok = true;
      if (fa && fa.caras && fa.caras.length && E.refs) {
        var mejor = Infinity;
        fa.caras.forEach(function (c) {
          var p = L.puntuacion(c.d, E.refs);
          if (p < mejor) mejor = p;
        });
        score = isFinite(mejor) ? mejor : 1.0;
      }
    } catch (e) {}
    if (!ok) {
      try {
        var hp = await alturaPersonaMaxima(lz);
        if (hp >= 0.25) ok = true;
      } catch (e) {}
    }
    if (!ok) return { ok: false, motivo: 'sin cara ni persona' };
    /* aceptada: guardamos su hash para dedup futuros */
    if (hash) _imgEstado.hashes.push(hash);
    return { ok: true, score: score };
  }
  /* v4.7: slug único para la carpeta de material (compartida entre recortador
     y descargador de imágenes). Ej.: "Juan Gabriel" → "JUAN_GABRIEL_material" */
  function _slugArtistaMaterial(nombre) {
    var base = (nombre || '').toUpperCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '')     // quita acentos
      .replace(/[\\/:*?"<>|]+/g, ' ')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '');
    return (base || 'ARTISTA') + '_material';
  }
  /* v12.2: limpia un nombre para que sea valido como carpeta/archivo en Windows
     (quita \ / : * ? " < > | y espacios raros), SIN cambiar mayus/minus ni
     meterle acentos: es el nombre que Diego escribio, respetado tal cual. */
  function _limpiarNombreFS(s) {
    return (s || '').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, '_')
      .replace(/_+/g, '_').replace(/^_|_$/g, '').trim();
  }
  /* v12.2: nombre de la carpeta de material. Si Diego lleno la casilla "Nombre
     de la carpeta", MANDA esa (ahi van imagenes Y video), sin importar lo que
     escriba en el buscador del personaje. Si esta vacia, el slug de siempre. */
  function _carpetaMaterialElegida(nombre) {
    var el = document.getElementById('carpeta-nombre');
    var puesto = _limpiarNombreFS(el && el.value || '');
    return puesto || _slugArtistaMaterial(nombre);
  }

  /* v4.6: filas de acompañantes dinámicas */
  function _imgPintarFilaAcomp(nombre, cantidad) {
    var wrap = document.getElementById('img-acomp-wrap');
    if (!wrap) return null;
    var fila = document.createElement('div');
    fila.className = 'img-acomp-fila';
    fila.style.cssText = 'display:flex;gap:8px;align-items:center;margin-bottom:6px';
    fila.innerHTML =
      '<label style="font-size:13px;color:var(--suave);flex:1">Con'
      + '  <input type="text" class="img-acomp-nombre" placeholder="otro artista, ej.: Juan Gabriel" value="' + (nombre || '').replace(/"/g, '&quot;') + '" style="width:calc(100% - 40px);margin-left:8px"></label>'
      + '<label style="font-size:13px;color:var(--suave)">Cantidad'
      + '  <input type="number" class="img-acomp-cant" min="1" max="50" step="1" value="' + (cantidad || 5) + '" style="width:70px;margin-left:8px"></label>'
      + '<button type="button" class="img-acomp-quitar secundario" title="Quitar esta fila" style="padding:4px 10px;font-size:14px">×</button>';
    wrap.appendChild(fila);
    fila.querySelector('.img-acomp-quitar').onclick = function () { fila.remove(); };
    return fila;
  }
  function _imgLeerAcomp() {
    var out = [];
    var wrap = document.getElementById('img-acomp-wrap');
    if (!wrap) return out;
    var filas = wrap.querySelectorAll('.img-acomp-fila');
    for (var i = 0; i < filas.length; i++) {
      var n = (filas[i].querySelector('.img-acomp-nombre') || {}).value || '';
      var c = parseInt((filas[i].querySelector('.img-acomp-cant') || {}).value || '0', 10);
      n = n.trim();
      if (!n || !isFinite(c) || c <= 0) continue;
      if (c > 50) c = 50;
      out.push({ con: n, cantidad: c });
    }
    return out;
  }

  async function _imgBuscarClick() {
    /* GUARD INMEDIATO antes de cualquier await — si no, dos clicks (o un
       doble-click) pueden disparar dos búsquedas en paralelo porque el
       primer check (!_imgEstado.buscando) es verdadero en los dos y
       nadie puso la bandera todavía. */
    if (_imgEstado.buscando) return;
    _imgEstado.buscando = true;
    var btnBuscar = document.getElementById('btn-img-buscar');
    var btnAbrir = document.getElementById('btn-img-abrir');
    var inpCant = document.getElementById('img-cantidad');
    var elEstado = document.getElementById('img-estado');
    var elLog = document.getElementById('img-log');
    /* ESTADO FINAL que verá el finally (sea cual sea el camino de salida) */
    var finalMsg = '';
    var carpetaResultado = null;
    /* watchdog: 180s por si la red se queda muerta sin salir
       (más tiempo porque ahora pueden ser N búsquedas) */
    var watchdog = setTimeout(function () {
      try { _imgSetProgreso(100, true); } catch (e) {}
    }, 180000);
    try {
      var ni = document.getElementById('nombre');
      var nombre = (E.nombreReal || (ni && ni.value || '')).trim();
      if (!nombre) {
        finalMsg = 'Pon antes el nombre del personaje arriba.';
        return;
      }
      /* v12.4: exige "Nombre de la carpeta" antes de descargar imágenes */
      var _elCarpImg = document.getElementById('carpeta-nombre');
      if (!_limpiarNombreFS(_elCarpImg && _elCarpImg.value || '')) {
        finalMsg = 'Pon antes el "Nombre de la carpeta" (en el paso Salida).';
        return;
      }
      /* v12.3: pista de oficio + sexo para que Google busque "nombre oficio"
         (no mezcle futbolistas con actores) y la foto de referencia sea del
         XY correcto. */
      var _elPi = document.getElementById('pista-busqueda');
      var _pistaImg = (_elPi && _elPi.value || '').trim();
      var _sexoImg = (typeof window !== 'undefined' && window.CC_sexoPista) ? window.CC_sexoPista : null;
      var cant = parseInt(inpCant && inpCant.value || '30', 10);
      if (!isFinite(cant) || cant < 5) cant = 30;
      if (cant > 200) cant = 200;
      var acomp = _imgLeerAcomp();   // [{con, cantidad}, ...]
      var baseDesc = null;
      try { baseDesc = await window.ClipCut.carpetaDescargasSistema(); } catch (e) {}
      if (!baseDesc) {
        finalMsg = 'No pude localizar tu carpeta Descargas.';
        return;
      }
      /* v4.7 + v12.2: UNIFICAR carpeta. Si Diego puso "Nombre de la carpeta",
         se usa ESA (ej. VF1); si no, {NOMBRE}_material. Así el vídeo final y
         las imágenes acaban SIEMPRE juntos en la misma carpeta de Descargas. */
      var nombreCarpeta = _carpetaMaterialElegida(nombre);
      var carpeta = baseDesc.replace(/[\\/]+$/, '') + '\\' + nombreCarpeta;
      if (btnBuscar) btnBuscar.disabled = true;
      if (btnAbrir) btnAbrir.hidden = true;
      if (elLog) { elLog.textContent = ''; elLog.style.display = 'none'; }
      _imgResetProgreso();
      _imgSetProgreso(3, false);
      /* lista de búsquedas: principal + N acompañantes */
      var busquedas = [{ etiqueta: nombre + ' (solo)', con: null, cantidad: cant }];
      for (var a = 0; a < acomp.length; a++) {
        busquedas.push({ etiqueta: nombre + ' + ' + acomp[a].con, con: acomp[a].con, cantidad: acomp[a].cantidad });
      }
      var total = busquedas.length, resultados = [];
      for (var i = 0; i < total; i++) {
        var b = busquedas[i];
        if (elEstado) elEstado.textContent = '(' + (i + 1) + '/' + total + ') Buscando "' + b.etiqueta + '" en DuckDuckGo…';
        _imgSetProgreso(5 + (i / total) * 90, false);
        try {
          var r1 = await window.ClipCut.buscarImagenes({ query: nombre, cantidad: b.cantidad, con: b.con, carpeta: carpeta, pista: (b.con ? '' : _pistaImg), sexo: _sexoImg });
          resultados.push({ etiqueta: b.etiqueta, pedidas: b.cantidad, descargadas: r1.descargadas || 0, repetidas: r1.repetidas || 0, fallidas: r1.fallidas || 0, carpeta: r1.carpeta });
          if (r1.carpeta) carpetaResultado = r1.carpeta;
        } catch (e) {
          resultados.push({ etiqueta: b.etiqueta, pedidas: b.cantidad, descargadas: 0, repetidas: 0, fallidas: 0, error: (e && e.message) || String(e) });
        }
      }
      _imgEstado.carpetaFinal = carpetaResultado;
      if (btnAbrir && carpetaResultado) btnAbrir.hidden = false;
      /* mensaje final: desglose por búsqueda */
      var totalGuardadas = 0, totalPedidas = 0;
      var lineas = [];
      for (var k = 0; k < resultados.length; k++) {
        var rr = resultados[k];
        totalGuardadas += rr.descargadas;
        totalPedidas += rr.pedidas;
        var marca = rr.descargadas >= rr.pedidas ? '✓' : (rr.descargadas > 0 ? '•' : '✗');
        var col = rr.descargadas >= rr.pedidas ? 'var(--ok)' : (rr.descargadas > 0 ? 'var(--texto)' : 'var(--mal)');
        var detErr = rr.error ? ' <span style="color:var(--mal)">(error: ' + rr.error.slice(0, 60) + ')</span>' : '';
        var detRep = rr.repetidas ? ' <small style="color:var(--suave)">[' + rr.repetidas + ' repetidas descartadas]</small>' : '';
        lineas.push('<li style="color:' + col + '">' + marca + ' <b>' + rr.etiqueta + '</b>: encontró <b>' + rr.descargadas + '</b> de ' + rr.pedidas + detRep + detErr + '</li>');
      }
      finalMsg = '<div style="color:var(--ok);font-weight:800;font-size:16px;margin-bottom:4px">✓ Terminado.</div>'
        + '<div><b>' + totalGuardadas + '</b> imágenes guardadas en <code>' + (carpetaResultado || carpeta) + '</code> (pediste ' + totalPedidas + ' en total).</div>'
        + '<ul style="margin:8px 0 0;padding-left:20px;font-size:13px">' + lineas.join('') + '</ul>';
    } catch (eFatal) {
      /* cualquier error no previsto cae aquí; el finally cierra limpio */
      if (!finalMsg) finalMsg = 'ERROR inesperado: ' + ((eFatal && eFatal.message) || eFatal);
    } finally {
      /* PASE LO QUE PASE (éxito, error, nombre vacío, DDG caído, 0 imágenes,
         excepción no capturada): barra 100 verde, botones re-habilitados,
         mensaje pintado y carpeta abierta. Doble escritura por si la salida
         fue drástica y el navegador no refrescó la barra. */
      clearTimeout(watchdog);
      try { _imgSetProgreso(100, true); } catch (e) {}
      try {
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(function () { try { _imgSetProgreso(100, true); } catch (e) {} });
        }
        setTimeout(function () { try { _imgSetProgreso(100, true); } catch (e) {} }, 50);
      } catch (e) {}
      try {
        if (elEstado && finalMsg) {
          if (/<[a-z]/i.test(finalMsg)) elEstado.innerHTML = finalMsg;
          else elEstado.textContent = finalMsg;
        }
      } catch (e) {}
      try { if (btnBuscar) btnBuscar.disabled = false; } catch (e) {}
      try { if (btnAbrir && carpetaResultado) btnAbrir.hidden = false; } catch (e) {}
      _imgEstado.buscando = false;
      /* v4.5: NO abrir la carpeta automaticamente. Antes el finally hacia
         abrirRuta() y la carpeta se abria sola antes de que Diego pulsara
         el boton. Ahora la carpeta se abre SOLO cuando el usuario pulsa
         el boton "Abrir carpeta". */
    }
  }
  function _imgAbrirClick() {
    if (_imgEstado.carpetaFinal && window.ClipCut && window.ClipCut.abrirRuta) window.ClipCut.abrirRuta(_imgEstado.carpetaFinal);
  }
  function conectarDescargadorImagenes() {
    if (_imgEstado.enlazado) return;
    var b = document.getElementById('btn-img-buscar');
    var ba = document.getElementById('btn-img-abrir');
    var bAdd = document.getElementById('btn-img-add-acomp');
    if (!b) { setTimeout(conectarDescargadorImagenes, 500); return; }
    /* un solo registro: onclick. (Antes había addEventListener + onclick =
       dos handlers por click = dos búsquedas simultáneas y duplicados). */
    b.onclick = _imgBuscarClick;
    if (ba) ba.onclick = _imgAbrirClick;
    /* v4.6: botón "+" para añadir una fila de personaje acompañante */
    if (bAdd) bAdd.onclick = function () { _imgPintarFilaAcomp('', 5); };
    /* listener de progreso: pinta log + mueve la barra amarilla durante la descarga */
    if (window.ClipCut && window.ClipCut.onImgProgreso) {
      window.ClipCut.onImgProgreso(function (d) {
        if (!_imgEstado.buscando) return;
        var elLog = document.getElementById('img-log');
        if (elLog) {
          elLog.style.display = 'block';
          elLog.textContent = (elLog.textContent + '\n' + d.linea).split('\n').slice(-30).join('\n');
          elLog.scrollTop = elLog.scrollHeight;
        }
        /* parsear "OK N/M: ..." para avanzar la barra en la fase de descarga (0-50%) */
        var m = /OK\s+(\d+)\s*\/\s*(\d+)/.exec(d.linea || '');
        if (m) {
          var n = parseInt(m[1], 10), tot = parseInt(m[2], 10);
          if (tot > 0) _imgSetProgreso(10 + (n / tot) * 40, false);
        }
      });
    }
    _imgEstado.enlazado = true;
  }
  /* intento adicional en cuanto la ventana carga, por si el DOMContentLoaded
     del final no termina de disparar el enlace */
  window.addEventListener('load', conectarDescargadorImagenes);

  window.agregarArchivoExterno = function (f) { agregarArchivos([f]); };
  function agregarArchivos(fs) {
    var nuevos = Array.prototype.slice.call(fs).filter(function (f) { return /video|\.mp4$|\.mov$|\.m4v$|\.webm$|\.mkv$/i.test(f.type + ' ' + f.name); });
    nuevos.sort(function (a, b) { return a.name.localeCompare(b.name, 'es', { numeric: true }); });
    var reciénAñadidos = [];
    nuevos.forEach(function (f) {
      if (E.archivos.length >= 50) return;
      if (E.archivos.some(function (x) { return x.file.name === f.name && x.file.size === f.size; })) return;
      var it = { file: f, estado: '', porcentaje: 100, duracion: null };
      E.archivos.push(it);
      reciénAñadidos.push(it);
    });
    pintaLista();
    /* carga la duración de los recién añadidos y actualiza la fila */
    reciénAñadidos.forEach(function (it) {
      leerDuracion(it.file, function (d) {
        it.duracion = d;
        if (it.durTxt) it.durTxt(d);
      });
    });
  }

  var temporizadorNombre = null;
  function alCambiarNombre() {
    clearTimeout(temporizadorNombre);
    E.nombreReal = null; E.fichaFoto = null;
    var n = $('nombre').value.trim();
    if (n.length < 3) { $('ficha').textContent = ''; return; }
    $('ficha').textContent = 'Comprobando el nombre…';
    temporizadorNombre = setTimeout(async function () {
      var corr = await corregirNombre(n);
      if ($('nombre').value.trim() !== n) return;
      /* v12.3: pasamos la pista de oficio y el sexo para elegir al XY correcto */
      var _elP = document.getElementById('pista-busqueda');
      var _pista = (_elP && _elP.value || '').trim();
      var _sexo = (typeof window !== 'undefined' && window.CC_sexoPista) ? window.CC_sexoPista : null;
      var f = await buscarFicha(corr || n, _pista, _sexo);
      if ($('nombre').value.trim() !== n) return;
      if (f) {
        E.nombreReal = f.nombre;
        E.fichaFoto = f.foto;
        $('ficha').innerHTML = (normalN(f.nombre) !== normalN(n) ? '<span class="bien">Se buscará como «' + f.nombre.replace(/[<>&]/g, '') + '»</span> · ' : '') +
          (f.desc || '').replace(/[<>&]/g, '') + (f.foto ? ' · con foto de referencia' : '');
      } else if (corr) {
        E.nombreReal = corr;
        $('ficha').innerHTML = '<span class="bien">Se buscará como «' + corr.replace(/[<>&]/g, '') + '»</span>';
      } else {
        $('ficha').textContent = 'Sin ficha (no pasa nada: la cara que más se repita en tus vídeos será el personaje).';
      }
    }, 700);
  }

  window.addEventListener('DOMContentLoaded', function () {
    $('entrada').addEventListener('change', function (ev) { agregarArchivos(ev.target.files || []); ev.target.value = ''; });
    var zona = $('zona-carga');
    zona.addEventListener('dragover', function (e) { e.preventDefault(); zona.classList.add('sobre'); });
    zona.addEventListener('dragleave', function () { zona.classList.remove('sobre'); });
    zona.addEventListener('drop', function (e) {
      e.preventDefault(); zona.classList.remove('sobre');
      agregarArchivos(e.dataTransfer.files || []);
    });
    $('nombre').addEventListener('input', alCambiarNombre);
    /* v12.3: al cambiar la PISTA de oficio o el SEXO, re-buscar la ficha para
       traer la foto del XY correcto (actor vs futbolista, etc.). */
    var _pb = document.getElementById('pista-busqueda');
    if (_pb) _pb.addEventListener('input', alCambiarNombre);
    var _rsx = document.querySelectorAll('input[name="cc-sexo-pista"]');
    for (var _i = 0; _i < _rsx.length; _i++) _rsx[_i].addEventListener('change', alCambiarNombre);
    $('btn-empezar').addEventListener('click', empezar);
    $('btn-parar').addEventListener('click', function () {
      E.cancelar = true;
      estado('Parando… se guarda lo ya montado.');
    });
    $('version').textContent = 'Eliminador de escenas · prueba 2.5 (sigue funcionando aunque minimices la ventana · timeout por vídeo: ninguno te deja clavada la pestaña)';
  });
})();

/* ================= ClipCut v1.1: pegamento con Electron ================= */
(function () {
  'use strict';
  /* v12.4: la ruta de salida ya NO se arrastra de sesiones anteriores (antes
     aparecia solo el <NOMBRE>_material viejo). Arranca vacia: la decide la
     casilla "Nombre de la carpeta" cada vez. */
  try { localStorage.removeItem('clipcut_carpeta'); } catch (e) {}
  window.CLIP_CARPETA = '';
  var $ = function (id) { return document.getElementById(id); };

  function pintarCarpeta() {
    var i = $('carpeta-salida'); if (i) i.value = window.CLIP_CARPETA || '';
    var ab = $('btn-abrir-carpeta'); if (ab) ab.disabled = !window.CLIP_CARPETA;
    actualizarBoton();
  }
  function actualizarBoton() {
    var b = $('btn-empezar'); if (!b) return;
    var tieneArchivos = (window.EscenasDebug && window.EscenasDebug.archivos && window.EscenasDebug.archivos.length) || false;
    b.disabled = !(tieneArchivos && window.CLIP_CARPETA) || !!window.__ccDescargaActiva;
  }

  /* URLs descargadas en esta sesión (para evitar duplicados) */
  var urlsBajadas = {};
  var descargando = false;
  var colaUrls = [];
  var urlsFallidas = [];   // v11.8: para que una URL que falla NO se borre en silencio
  var urlsOk = 0;          // v11.8: cuantas se anadieron bien en la tanda
  /* v10.42: ¿hay una descarga de URL en curso o en cola? Mientras la haya, el
     botón "Analizar y montar" se bloquea para no lanzar el recortador antes de
     que el vídeo esté bajado. OJO: antes era una función (descargaEnCurso) pero
     vivía en este bloque y pintaLista()/empezar() están en OTRO scope y no la
     veían -> tiraban ReferenceError al añadir el vídeo y el botón quedaba
     disponible. Ahora usamos una bandera en window, que TODOS los scopes leen. */
  window.__ccDescargaActiva = false;
  function marcarDescargaActiva() { window.__ccDescargaActiva = (descargando || colaUrls.length > 0); }
  function encolarUrl(url) {
    if (!url) return false;
    if (colaUrls.indexOf(url) >= 0 || urlsBajadas[url]) return false;
    colaUrls.push(url);
    marcarDescargaActiva();
    return true;
  }
  async function procesarCola() {
    while (colaUrls.length && !descargando) {
      var next = colaUrls.shift();
      await bajarUrl(next);
    }
    pintarResumenTanda();
  }
  /* v11.8: arranca una tanda nueva (resetea el conteo) */
  function iniciarDescarga(primera) {
    urlsFallidas = []; urlsOk = 0;
    bajarUrl(primera).then(procesarCola);
  }
  /* v11.8: al terminar la tanda, si ALGUNA fallo, la muestra de forma fija
     (antes el error de una se borraba cuando arrancaba la siguiente, y parecia
     que "se la comia"). Si todo salio bien, no toca el ultimo "Anadido". */
  function pintarResumenTanda() {
    if (!urlsFallidas.length) return;
    var el = $('estado-url'); if (!el) return;
    var html = (urlsOk ? '<span style="color:#2ea043">✓ ' + urlsOk + ' anadida' + (urlsOk > 1 ? 's' : '') + '</span> · ' : '')
      + '<span style="color:#e06c6c">✗ ' + urlsFallidas.length + ' no se pudo bajar</span>'
      + '<div style="margin-top:6px; font-size:0.9em; color:var(--suave)">';
    urlsFallidas.forEach(function (f) {
      html += '<div style="margin-top:4px"><span style="color:#e06c6c">✗</span> ' + f.url + '<br><small>' + f.motivo + '</small></div>';
    });
    html += '</div>';
    el.innerHTML = html;
  }

  async function actualizarInfoDescargas() {
    try {
      var r = await window.ClipCut.tamDescargasUrl();
      var el = $('info-descargas');
      if (!el) return;
      if (!r || !r.n) { el.textContent = ''; return; }
      el.textContent = r.n + ' archivo(s) de URL ocupando ' + (r.bytes / 1048576).toFixed(1) + ' MB';
    } catch (e) {}
  }

  /* Parser del stdout de yt-dlp para extraer % y velocidad */
  var progresoActual = { pct: null, vel: null, eta: null };
  function parseProgresoYtdlp(linea) {
    /* ejemplo: [download]  45.3% of ~ 123.45MiB at 8.5MiB/s ETA 00:12 */
    var m = linea.match(/\[download\]\s+([\d.]+)%\s+of\s+~?\s*[\d.]+\w+(?:\s+at\s+([\d.]+\w+)\/s)?(?:\s+ETA\s+([\d:]+))?/);
    if (m) {
      progresoActual.pct = parseFloat(m[1]);
      progresoActual.vel = m[2] || progresoActual.vel;
      progresoActual.eta = m[3] || null;
      return true;
    }
    /* fase de "Merging formats..." o "Destination:" */
    if (/\[Merger\]|\[ffmpeg\]|Merging formats/i.test(linea)) {
      progresoActual.fase = 'uniendo pistas…';
      return true;
    }
    return false;
  }
  var tituloDescargaActual = '';
  /* v10.41: un solo sitio que dibuja el estado de la descarga de URL, con el
     aviso "(N en cola)" SIEMPRE que haya cola. Antes el "en cola" solo se
     pintaba dentro del manejador de progreso, así que al encolar una URL en la
     fase de "Consultando enlace…" o entre ticks, el aviso tardaba en salir
     (parecía que se bugeaba). Ahora se llama también al instante de encolar. */
  function pintarEstadoUrl() {
    var el = $('estado-url');
    if (!el) return;
    var cola = colaUrls.length ? '  <small style="color:var(--suave)">(' + colaUrls.length + ' en cola)</small>' : '';
    if (descargando) {
      var base;
      if (!tituloDescargaActual) {
        base = '🔎 Consultando enlace…';
      } else if (progresoActual.fase) {
        base = '⬇ ' + tituloDescargaActual + ' · ' + progresoActual.fase;
      } else if (progresoActual.pct != null) {
        base = '⬇ ' + tituloDescargaActual + ' · <b>' + progresoActual.pct.toFixed(1) + '%</b>';
        if (progresoActual.vel) base += ' a ' + progresoActual.vel + '/s';
        if (progresoActual.eta) base += ' · faltan ' + progresoActual.eta;
      } else {
        base = '⬇ Descargando ' + tituloDescargaActual + '…';
      }
      el.innerHTML = base + cola;
    } else if (colaUrls.length) {
      el.innerHTML = '⏳ <b>' + colaUrls.length + '</b> en cola, empezando…';
    }
  }
  if (window.ClipCut && window.ClipCut.onUrlProgreso) {
    window.ClipCut.onUrlProgreso(function (d) {
      if (!descargando) return;
      /* las líneas pueden venir pegadas: dividimos por salto de línea */
      var lineas = String(d.linea || '').split(/\r?\n|\r/);
      var cambio = false;
      lineas.forEach(function (l) { if (parseProgresoYtdlp(l)) cambio = true; });
      if (!cambio) return;
      pintarEstadoUrl();
    });
  }

  async function bajarUrl(url) {
    url = (url || '').trim();
    if (!url) return;
    if (!/^https?:\/\//i.test(url)) {
      $('estado-url').textContent = 'Eso no parece una URL (debe empezar por http:// o https://).';
      return;
    }
    if (urlsBajadas[url]) {
      $('estado-url').textContent = '⚠ Esa URL ya la descargaste en esta sesión: "' + (urlsBajadas[url].titulo || 'sin título') + '". Si quieres volver a bajarla, cierra y vuelve a abrir ClipCut.';
      return;
    }
    descargando = true;
    marcarDescargaActiva();
    actualizarBoton();   /* v10.40: bloquea "Analizar y montar" al empezar a bajar */
    progresoActual = { pct: null, vel: null, eta: null, fase: null };
    tituloDescargaActual = '';
    pintarEstadoUrl();   /* 🔎 Consultando enlace… (+ cola si la hay) */
    var titulo = null;
    try { titulo = await window.ClipCut.tituloUrl(url); } catch (e) {}
    var etiq = titulo ? '"' + titulo + '"' : url.slice(0, 60) + '…';
    tituloDescargaActual = etiq;
    pintarEstadoUrl();   /* ⬇ Descargando … (+ cola si la hay) */
    try {
      var ruta = await window.ClipCut.descargarUrl(url);
      /* Leemos el archivo descargado por IPC (más fiable que fetch(file://),
         que las últimas versiones de Electron bloquean por seguridad). Si por
         algún motivo el IPC no existe en esta instalación, caemos a fetch. */
      var bytes = null;
      if (window.ClipCut.leerArchivoBytes) {
        try { bytes = await window.ClipCut.leerArchivoBytes(ruta); } catch (eIPC) { bytes = null; }
      }
      var bl;
      if (bytes) {
        bl = new Blob([bytes], { type: 'video/mp4' });
      } else {
        var resp = await fetch('file:///' + ruta.replace(/\\/g, '/'));
        bl = await resp.blob();
      }
      var nom = (titulo ? titulo.replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 80) + '.mp4' : ruta.split(/[\\/]/).pop());
      var f = new File([bl], nom, { type: bl.type || 'video/mp4' });
      if (window.agregarArchivoExterno) window.agregarArchivoExterno(f);
      urlsBajadas[url] = { titulo: titulo || nom, ruta: ruta };
      urlsOk++;
      $('estado-url').innerHTML = '✓ Añadido: ' + etiq + (colaUrls.length ? '  <small style="color:var(--suave)">(' + colaUrls.length + ' en cola)</small>' : '');
      actualizarInfoDescargas();
    } catch (e) {
      urlsFallidas.push({ url: url, motivo: (e.message || String(e)).slice(0, 300) });
      $('estado-url').innerHTML = '✗ No se pudo bajar: ' + (e.message || e).slice(0, 300);
    } finally {
      descargando = false;
      progresoActual = { pct: null, vel: null, eta: null };
      tituloDescargaActual = '';
      /* v10.40: si no queda nada en cola, re-habilita el botón; si aún hay URLs
         encoladas, la bandera sigue true y queda bloqueado hasta que terminen. */
      marcarDescargaActiva();
      actualizarBoton();
    }
  }

  document.addEventListener('DOMContentLoaded', function () {
    pintarCarpeta();
    actualizarInfoDescargas();

    /* Elegir carpeta de salida */
    var bc = $('btn-carpeta');
    if (bc) bc.addEventListener('click', async function () {
      var c = await window.ClipCut.elegirCarpeta();
      if (c) { window.CLIP_CARPETA = c; localStorage.setItem('clipcut_carpeta', c); pintarCarpeta(); }
    });

    /* Botón "Abrir" carpeta de resultados */
    var ac = $('btn-abrir-carpeta');
    if (ac) ac.addEventListener('click', function () {
      if (window.CLIP_CARPETA) window.ClipCut.abrirRuta(window.CLIP_CARPETA);
    });

    /* Botón "Ver en carpeta" tras un montaje */
    var ab = $('abrir-carpeta');
    if (ab) ab.addEventListener('click', function () {
      var r = ab.dataset.ruta || window.CLIP_CARPETA;
      if (r) window.ClipCut.abrirEnExplorador(r);
    });

    /* URLs: pegar + descarga automática. Si ya hay una descargando, se encola. */
    var ui = $('url-input');
    if (ui) {
      ui.addEventListener('paste', function (ev) {
        setTimeout(function () {
          var v = ui.value.trim();
          if (v && /^https?:\/\//i.test(v)) {
            ui.value = '';
            if (descargando) { if (encolarUrl(v)) pintarEstadoUrl(); }
            else { iniciarDescarga(v); }
          }
        }, 10);
      });
      ui.addEventListener('keydown', function (ev) {
        if (ev.key !== 'Enter') return;
        ev.preventDefault();
        var v = ui.value.trim();
        if (!v) return;
        ui.value = '';
        if (descargando) { if (encolarUrl(v)) pintarEstadoUrl(); }
        else { iniciarDescarga(v); }
      });
    }

    /* Botón "Pegar" lee el portapapeles del sistema. Encola si ya hay descarga. */
    var bp = $('btn-pegar');
    if (bp) bp.addEventListener('click', async function () {
      var txt = (await window.ClipCut.leerPortapapeles()) || '';
      txt = txt.trim();
      if (!txt) {
        if (!descargando) $('estado-url').textContent = 'El portapapeles está vacío.';
        return;
      }
      if (descargando) { if (encolarUrl(txt)) pintarEstadoUrl(); }
      else { iniciarDescarga(txt); }
    });

    /* Botón "Ver carpeta de descargas" */
    var bvd = $('btn-ver-descargas');
    if (bvd) bvd.addEventListener('click', async function () {
      var ruta = await window.ClipCut.dirDescargasUrl();
      if (ruta) window.ClipCut.abrirRuta(ruta);
    });

    /* Botón "Vaciar descargas de URL" */
    var bv = $('btn-vaciar-url');
    if (bv) bv.addEventListener('click', async function () {
      var r = await window.ClipCut.vaciarDescargasUrl();
      if (r && r.ok && !r.cancelado) {
        $('estado-url').textContent = 'Se borraron ' + r.borrados + ' archivo(s) (' + (r.bytes / 1048576).toFixed(1) + ' MB).';
        /* las URLs del historial de sesión siguen marcadas como "ya bajadas" (es intencional) */
        actualizarInfoDescargas();
      }
    });

    /* Actualiza el estado del botón cuando cambia la lista de vídeos */
    var obs = new MutationObserver(actualizarBoton);
    var ul = $('lista'); if (ul) obs.observe(ul, { childList: true });

    /* Nombre del artista: lo mantengo por sesión */
    var ni = $('nombre');
    var nombreSesion = sessionStorage.getItem('clipcut_nombre_sesion') || '';
    if (ni && nombreSesion && !ni.value) {
      ni.value = nombreSesion;
      /* dispara el buscador de ficha */
      ni.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (ni) ni.addEventListener('input', function () {
      sessionStorage.setItem('clipcut_nombre_sesion', ni.value || '');
    });

    /* Botón REFRESCAR — se enlaza ANTES que nada, para que no dependa
       de que otro setup termine bien. */
    function hacerRefresh() {
      try {
        if (E.trabajando) { E.cancelar = true; }
        E.archivos = [];
        E.resultado = null;
        E.refs = null;
        E.analisis = null;
        E.planes = null;
        E.nombreReal = '';
        E.fichaFoto = null;
        E.generoPers = null;
        try { urlsBajadas = {}; } catch (e) {}
        try { pintaLista(); } catch (e) {}
        var ni2 = document.getElementById('nombre');
        if (ni2) ni2.value = '';
        try { sessionStorage.removeItem('clipcut_nombre_sesion'); } catch (e) {}
        var fi = document.getElementById('ficha');
        if (fi) fi.innerHTML = '';
        var ids = ['estado-url','estado-a','estado-b','crono','eta','resumen-carga'];
        ids.forEach(function (id) { var el = document.getElementById(id); if (el) el.textContent = ''; });
        var pr = document.getElementById('progreso'); if (pr) pr.hidden = true;
        var zr = document.getElementById('zona-resultado'); if (zr) zr.hidden = true;
        var ba = document.getElementById('barra'); if (ba) ba.value = 0;
        var b = document.getElementById('btn-refrescar');
        if (b) {
          var t0 = b.textContent;
          b.textContent = '✓ Listo';
          setTimeout(function () { b.textContent = t0 || '↻ Refrescar'; }, 1200);
        }
      } catch (err) {
        try { location.reload(); } catch (e) {}
      }
    }
    /* un solo registro (onclick): si pusiéramos addEventListener Y onclick se
       ejecutaría dos veces por click */
    var br = document.getElementById('btn-refrescar');
    if (br) {
      br.onclick = hacerRefresh;
    } else {
      setTimeout(function () {
        var b2 = document.getElementById('btn-refrescar');
        if (b2) b2.onclick = hacerRefresh;
      }, 500);
    }

    /* DESCARGADOR DE IMÁGENES (v3) — ya en orden seguro, al final, envuelto en try
       para que nada previo se vea afectado si falla */
    try { conectarDescargadorImagenes(); } catch (e) {}

    /* v4.7: AUTO-APUNTAR la carpeta de salida del recortador a la misma
       carpeta de material donde se guardan las imágenes. Cada vez que el
       usuario escribe/cambia el nombre del personaje, se calcula
       {Descargas}/{NOMBRE}_material y se establece como CLIP_CARPETA. Así
       el video final del recortador y las imágenes acaban en la MISMA carpeta.
       Si el usuario quiere otra carpeta, basta con que pulse "Elegir carpeta…". */
    var _autoCarpTimer = null;
    /* v12.4: la ruta de salida la decide SOLO la casilla "Nombre de la carpeta".
       Ya NO se auto-rellena con el nombre del personaje. Si la casilla está
       vacía, la ruta mostrada queda vacía (al guardar, de todas formas, cae en
       Descargas\<NOMBRE>_material como respaldo). */
    /* v12.4: habilita/bloquea "Descargar imágenes" y "Analizar y montar" según
       haya o no "Nombre de la carpeta". Sin carpeta puesta, ambos bloqueados. */
    function _sincronizarBotonesCarpeta() {
      try { if (typeof actualizarBoton === 'function') actualizarBoton(); } catch (e) {}
      try {
        var bi = document.getElementById('btn-img-buscar');
        var buscando = (typeof _imgEstado !== 'undefined' && _imgEstado && _imgEstado.buscando);
        if (bi && !buscando) bi.disabled = !window.CLIP_CARPETA;
      } catch (e) {}
    }
    async function _autoCarpetaMaterial() {
      try {
        var elCarp = document.getElementById('carpeta-nombre');
        /* v12.6: limpieza INLINE. _limpiarNombreFS vive en otro módulo (IIFE)
           y aquí no se ve; por eso antes carpPuesta salía vacío y los botones
           quedaban bloqueados. Mismo criterio que _limpiarNombreFS. */
        var carpPuesta = (elCarp && elCarp.value || '').replace(/[\\/:*?"<>|]+/g, ' ')
          .replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').trim();
        var i = document.getElementById('carpeta-salida');
        if (!carpPuesta) {
          window.CLIP_CARPETA = null;
          try { localStorage.removeItem('clipcut_carpeta'); } catch (e) {}
          if (i) i.value = '';
          var ab0 = document.getElementById('btn-abrir-carpeta'); if (ab0) ab0.disabled = true;
          _sincronizarBotonesCarpeta();
          return;
        }
        if (!window.ClipCut || !window.ClipCut.carpetaDescargasSistema) return;
        var baseDesc = await window.ClipCut.carpetaDescargasSistema();
        if (!baseDesc) return;
        var carp = baseDesc.replace(/[\\/]+$/, '') + '\\' + carpPuesta;
        window.CLIP_CARPETA = carp;
        try { localStorage.setItem('clipcut_carpeta', carp); } catch (e) {}
        if (i) i.value = carp;
        var ab = document.getElementById('btn-abrir-carpeta'); if (ab) ab.disabled = false;
        _sincronizarBotonesCarpeta();
      } catch (e) {}
    }
    /* al escribir el "Nombre de la carpeta", actualiza la ruta al instante */
    var inpCarp = document.getElementById('carpeta-nombre');
    if (inpCarp) {
      inpCarp.addEventListener('input', function () {
        clearTimeout(_autoCarpTimer);
        _autoCarpTimer = setTimeout(_autoCarpetaMaterial, 250);
      });
    }
    /* al abrir: carpeta vacía → ambos botones bloqueados */
    _sincronizarBotonesCarpeta();
  });
})();
