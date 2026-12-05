/* detector-texto-ocr.js — v7.0
 * Puerto fiel del detector + lector de texto de la extensión Chrome
 * "Descargador de imágenes de Google v1.9.1" de Diego, dentro de ClipCut.
 *
 * A diferencia del PaddleOCR de ClipCut (modelo_texto.js) que SOLO detecta
 * dónde hay texto, estos dos modelos ONNX también LO LEEN:
 *   - texto_det.onnx  → mapa de probabilidad de dónde hay texto
 *   - texto_rec.onnx  → secuencia de letras (CTC decoding)
 *
 * Lógica (idéntica a la de la extensión, fondo.js + caras.js):
 *   1. Encuentra manchas de texto con flood-fill sobre el mapa de det.
 *   2. Lee las 4 cajas más grandes con el reconocedor.
 *   3. Filtra ruido del OCR con la función textoClaro.
 *   4. Decide si la foto es sucia:
 *       - sin texto claro → LIMPIA
 *       - único texto == nombre del artista → LIMPIA (cartel/afiche válido)
 *       - texto distinto en los bordes → "marca, logo o firma" → SUCIA
 *       - texto distinto en el centro → "texto añadido" → SUCIA
 */
(function () {
  'use strict';

  if (!window.ClipCut || !window.ClipCut.onDetectarTextoImagen) {
    console.warn('[detector-ocr] preload no expone los puentes IPC');
    return;
  }
  if (typeof ort === 'undefined') {
    console.warn('[detector-ocr] ONNX Runtime (ort) no está cargado');
    return;
  }

  /* ------------- carga de los 3 modelos ------------- */
  let motor = null;
  function cargarMotor() {
    if (motor) return motor;
    motor = (async function () {
      /* los binarios WASM están en src/renderer/lib/ort/ */
      try { ort.env.wasm.wasmPaths = 'lib/ort/'; } catch (e) {}
      try { ort.env.wasm.numThreads = Math.min(4, (navigator && navigator.hardwareConcurrency) || 2); }
      catch (e) { try { ort.env.wasm.numThreads = 1; } catch (e2) {} }
      const opc = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
      /* los .onnx y texto_claves.txt se piden al main por IPC */
      const [bytesDet, bytesRec, clavesTxt] = await Promise.all([
        window.ClipCut.leerModeloOcr('texto_det.onnx'),
        window.ClipCut.leerModeloOcr('texto_rec.onnx'),
        window.ClipCut.leerModeloOcr('texto_claves.txt')
      ]);
      const u8Det = new Uint8Array(bytesDet.data ? bytesDet.data : bytesDet);
      const u8Rec = new Uint8Array(bytesRec.data ? bytesRec.data : bytesRec);
      const [det, rec] = await Promise.all([
        ort.InferenceSession.create(u8Det, opc),
        ort.InferenceSession.create(u8Rec, opc)
      ]);
      /* el claves.txt viene como Buffer de Node → string */
      let claves;
      if (typeof clavesTxt === 'string') claves = clavesTxt;
      else if (clavesTxt && clavesTxt.data) claves = new TextDecoder('utf-8').decode(new Uint8Array(clavesTxt.data));
      else claves = new TextDecoder('utf-8').decode(new Uint8Array(clavesTxt));
      const tabla = ['·'].concat(claves.split(/\r?\n/).filter(function (x, k, a) {
        return !(k === a.length - 1 && x === '');
      })).concat([' ']);
      try { console.log('[detector-ocr] motor listo, ' + tabla.length + ' caracteres'); } catch (e) {}
      return { det, rec, tabla };
    })();
    motor.catch(function () { motor = null; });
    return motor;
  }

  /* una sola inferencia a la vez (wasm single-threaded fallback) */
  let colaTexto = Promise.resolve();
  function enColaTexto(fn) {
    const p = colaTexto.then(fn, fn);
    colaTexto = p.catch(function () {});
    return p;
  }

  async function cargarImagen(bytes) {
    let u8;
    if (bytes instanceof Uint8Array) u8 = bytes;
    else if (bytes && bytes.data && Array.isArray(bytes.data)) u8 = new Uint8Array(bytes.data);
    else if (Array.isArray(bytes)) u8 = new Uint8Array(bytes);
    else u8 = new Uint8Array(bytes);
    const blob = new Blob([u8]);
    const url = URL.createObjectURL(blob);
    try {
      const img = new Image();
      await new Promise(function (res, rej) {
        img.onload = res;
        img.onerror = function () { rej(new Error('no se pudo decodificar')); };
        img.src = url;
      });
      return { img, url };
    } catch (e) {
      URL.revokeObjectURL(url);
      throw e;
    }
  }

  function lienzoDe(img, lado) {
    const k = Math.min(1, lado / Math.max(img.naturalWidth, img.naturalHeight));
    const W = Math.max(1, Math.round(img.naturalWidth * k));
    const H = Math.max(1, Math.round(img.naturalHeight * k));
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.drawImage(img, 0, 0, W, H);
    return { c, x, W, H };
  }

  /* === lógica textos() === clavada de caras.js de la extensión ===
     Devuelve array de {caja, t, c} con las cajas de texto detectadas y leídas. */
  async function textos(img) {
    const M = await cargarMotor();
    const k = 800 / Math.max(img.naturalWidth, img.naturalHeight);
    const W = Math.max(32, Math.round(img.naturalWidth * k / 32) * 32);
    const H = Math.max(32, Math.round(img.naturalHeight * k / 32) * 32);
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.drawImage(img, 0, 0, W, H);
    const d = x.getImageData(0, 0, W, H).data;
    const N = W * H, ent = new Float32Array(3 * N);
    const media = [0.485, 0.456, 0.406], desv = [0.229, 0.224, 0.225];
    for (let p = 0, q = 0; p < N; p++, q += 4) {
      ent[p]         = (d[q + 2] / 255 - media[0]) / desv[0];
      ent[N + p]     = (d[q + 1] / 255 - media[1]) / desv[1];
      ent[2 * N + p] = (d[q]     / 255 - media[2]) / desv[2];
    }
    const sal = await enColaTexto(function () {
      return M.det.run({ [M.det.inputNames[0]]: new ort.Tensor('float32', ent, [1, 3, H, W]) });
    });
    const prob = sal[M.det.outputNames[0]].data;
    const lab = new Int32Array(N), pila = new Int32Array(N);
    const cajas = [];
    let n = 0;
    for (let p0 = 0; p0 < N; p0++) {
      if (prob[p0] <= 0.3 || lab[p0]) continue;
      n++;
      let tope = 0, area = 0, suma = 0, x0 = W, y0 = H, x1 = -1, y1 = -1;
      pila[tope++] = p0; lab[p0] = n;
      while (tope) {
        const p = pila[--tope], px = p % W, py = (p / W) | 0;
        area++; suma += prob[p];
        if (px < x0) x0 = px; if (px > x1) x1 = px;
        if (py < y0) y0 = py; if (py > y1) y1 = py;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = py + dy; if (yy < 0 || yy >= H) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = px + dx; if (xx < 0 || xx >= W) continue;
            const q = yy * W + xx;
            if (prob[q] > 0.3 && !lab[q]) { lab[q] = n; pila[tope++] = q; }
          }
        }
      }
      if (area < 12 || suma / area < 0.6) continue;
      const w = x1 - x0 + 1, h = y1 - y0 + 1, dd = 1.5 * area / (2 * (w + h));
      const cj = [
        Math.max(0, x0 - dd) / W,
        Math.max(0, y0 - dd) / H,
        Math.min(W, x1 + 1 + dd) / W,
        Math.min(H, y1 + 1 + dd) / H
      ];
      const ch = cj[3] - cj[1], cw = cj[2] - cj[0];
      if (ch < 0.012 || cw / ch < 1.5) continue;
      cajas.push(cj);
    }
    cajas.sort(function (a, b) {
      return (b[3] - b[1]) * (b[2] - b[0]) - (a[3] - a[1]) * (a[2] - a[0]);
    });
    const alta = lienzoDe(img, 1600);
    const res = [];
    for (let i = 0; i < cajas.slice(0, 4).length; i++) {
      const cj = cajas[i];
      const sx = Math.floor(cj[0] * alta.W), sy = Math.floor(cj[1] * alta.H);
      const sw = Math.max(2, Math.ceil((cj[2] - cj[0]) * alta.W));
      const sh = Math.max(2, Math.ceil((cj[3] - cj[1]) * alta.H));
      const rw = Math.max(8, Math.min(960, Math.ceil(48 * sw / sh)));
      const rc = document.createElement('canvas');
      rc.width = rw; rc.height = 48;
      const rx = rc.getContext('2d', { willReadFrequently: true });
      rx.drawImage(alta.c, sx, sy, sw, sh, 0, 0, rw, 48);
      const rd = rx.getImageData(0, 0, rw, 48).data, RN = rw * 48, re = new Float32Array(3 * RN);
      for (let p = 0, q = 0; p < RN; p++, q += 4) {
        re[p]           = (rd[q + 2] / 255 - 0.5) / 0.5;
        re[RN + p]      = (rd[q + 1] / 255 - 0.5) / 0.5;
        re[2 * RN + p]  = (rd[q]     / 255 - 0.5) / 0.5;
      }
      const o = await enColaTexto(function () {
        return M.rec.run({ [M.rec.inputNames[0]]: new ort.Tensor('float32', re, [1, 3, 48, rw]) });
      });
      const t = o[M.rec.outputNames[0]], dims = t.dims, T = dims[1], C = dims[2], v = t.data;
      let txt = '', confs = 0, nc = 0, prev = 0;
      for (let ti = 0; ti < T; ti++) {
        let mi = 0, mv = -1;
        for (let j = 0; j < C; j++) { const z = v[ti * C + j]; if (z > mv) { mv = z; mi = j; } }
        if (mi !== prev && mi !== 0) { txt += M.tabla[mi] || '?'; confs += mv; nc++; }
        prev = mi;
      }
      res.push({
        caja: cj.map(function (z) { return Math.round(z * 1000) / 1000; }),
        t: txt,
        c: nc ? Math.round(confs / nc * 100) / 100 : 0
      });
    }
    return res;
  }

  /* === reglas de limpieza — clavadas de fondo.js de la extensión === */
  function normalizarNombre(s) {
    return String(s || '')
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }
  function textoCoincide(nombre, leido) {
    const n = normalizarNombre(nombre);
    const l = normalizarNombre(leido);
    if (!n || !l) return false;
    /* consideramos que coinciden si al menos una palabra del nombre está en el texto leído */
    const parts = n.split(' ').filter(function (p) { return p.length >= 3; });
    for (let i = 0; i < parts.length; i++) {
      if (l.indexOf(parts[i]) >= 0) return true;
    }
    return false;
  }
  function textoClaro(x) {
    const limpio = String(x.t || '').replace(/[^A-Za-zÀ-ÿ0-9]/g, '');
    const raros = String(x.t || '').replace(/[\x00-\x7FÀ-ÿ]/g, '').length;
    if (raros > limpio.length) return false;
    /* v9.1: umbrales de confianza más AGRESIVOS para pillar texto que v7.x
       dejaba pasar — Diego vio demasiadas fotos con letras aún en v9.0.
       Antes: 3+chars/0.75, 5+/0.6, 2/0.9
       Ahora: 3+chars/0.6, 4+/0.5, 2/0.8 — baja todos los umbrales para
       detectar también texto que el OCR lee con menos confianza
       (típicamente, texto estilizado o con filtros de miniatura). */
    return (limpio.length >= 3 && x.c >= 0.6)
        || (limpio.length >= 4 && x.c >= 0.5)
        || (limpio.length === 2 && x.c >= 0.8);
  }
  function suciedad(nombre, letras) {
    if (!Array.isArray(letras)) return null;
    const claras = letras.filter(textoClaro);
    if (!claras.length) return null;
    const conNombre = claras.filter(function (l) { return textoCoincide(nombre, l.t); });
    const otras = claras.filter(function (l) { return !textoCoincide(nombre, l.t); });
    if (conNombre.length && !otras.length) return null;
    /* v9.1: si hay 2+ textos claros distintos del nombre, es DEFINITIVAMENTE
       una miniatura/portada/montaje de texto — rechazamos sin mirar posición.
       Esto pilla las miniaturas de YouTube con 2 líneas de texto grande. */
    if (otras.length >= 2) return 'varias letras encima (miniatura/portada)';
    const caja = (otras[0] || claras[0]).caja;
    const cx = (caja[0] + caja[2]) / 2, cy = (caja[1] + caja[3]) / 2;
    /* v9.1: zona central un pelín más estricta (0.18-0.82 → 0.13-0.87 era
       antes). Hacemos que la "zona central" sea más amplia para pillar más
       textos añadidos en el centro de la foto. */
    if (cy < 0.18 || cy > 0.82 || cx < 0.15 || cx > 0.85) return 'marca, logo o firma';
    return 'texto añadido';
  }

  /* === integración con ClipCut: recibe petición de main, devuelve veredicto === */
  async function analizar(bytes, nombreArtista) {
    const cargada = await cargarImagen(bytes);
    try {
      const letras = await textos(cargada.img);
      const motivo = suciedad(nombreArtista || '', letras);
      /* Texto resumen de los primeros 2 textos leídos, útil para debug */
      const resumen = letras
        .filter(textoClaro)
        .slice(0, 2)
        .map(function (l) { return l.t.trim(); })
        .filter(function (t) { return t; })
        .join(' | ');
      try { console.log('[detector-ocr]', motivo || 'LIMPIA', '-', resumen); } catch (e) {}
      return { limpia: !motivo, motivo: motivo || '', textoLeido: resumen };
    } finally {
      URL.revokeObjectURL(cargada.url);
    }
  }

  window.ClipCut.onDetectarTextoImagen(async function (datos) {
    if (!datos || !datos.id) return;
    try {
      const r = await analizar(datos.bytes, datos.artista || '');
      /* main.js (v7.0) espera un objeto. Pero para no romper los puentes viejos
         también convertimos a un pct equivalente: 100% si sucia, 0% si limpia. */
      window.ClipCut.responderDetectarTexto(datos.id, r.limpia ? 0 : 100, r);
    } catch (e) {
      try { console.warn('[detector-ocr] error:', e && (e.message || e)); } catch (_) {}
      window.ClipCut.responderDetectarTexto(datos.id, 0, { limpia: true, motivo: 'error', textoLeido: '' });
    }
  });

  /* precarga al abrir la ventana */
  setTimeout(function () {
    cargarMotor().then(function () {
      try { console.log('[detector-ocr] precargado ✔'); } catch (e) {}
    }).catch(function (e) {
      try { console.warn('[detector-ocr] no precargó:', e && (e.message || e)); } catch (_) {}
    });
  }, 2500);
})();
