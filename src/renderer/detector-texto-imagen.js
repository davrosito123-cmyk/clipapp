/* detector-texto-imagen.js — v6.0
 * Analiza una imagen descargada y devuelve qué porcentaje de su área
 * está cubierto por texto (letras). Reutiliza el modelo PaddleOCR
 * que ClipCut ya empaqueta (window.MODELO_TEXTO) y TensorFlow.js
 * (expuesto por face-api como faceapi.tf), SIN tocar el app.js del
 * recortador. Se comunica con main.js por IPC: main manda los bytes
 * de la imagen, este script devuelve el porcentaje.
 *
 * Independiente del detector de texto que usa el recortador en video:
 * el modelo se carga aparte (en primera llamada) para no mezclarse con
 * el pipeline del análisis de escenas.
 */
(function () {
  'use strict';

  if (!window.ClipCut || !window.ClipCut.onDetectarTextoImagen) {
    console.warn('[texto-imagen] preload no expone los puentes IPC');
    return;
  }

  var TW = 512, TH = 288;
  var modeloCache = null;

  function esperarGlobals() {
    return new Promise(function (res) {
      var ini = Date.now();
      (function loop() {
        if (typeof faceapi !== 'undefined' && faceapi.tf && typeof window.MODELO_TEXTO !== 'undefined') return res(true);
        if (Date.now() - ini > 30000) return res(false);
        setTimeout(loop, 150);
      })();
    });
  }

  async function cargarModeloTexto() {
    if (modeloCache) return modeloCache;
    modeloCache = (async function () {
      var ok = await esperarGlobals();
      if (!ok) throw new Error('faceapi.tf o MODELO_TEXTO no cargaron');
      var tf = faceapi.tf;
      var M = window.MODELO_TEXTO;
      var bin = Uint8Array.from(atob(M.bin), function (c) { return c.charCodeAt(0); }).buffer;
      var mod = await tf.loadGraphModel(tf.io.fromMemory({
        modelTopology: M.topologia,
        weightSpecs: M.pesos,
        weightData: bin,
        signature: M.firma
      }));
      /* warm-up para no pagar el primer tiro completo en caliente */
      var z = tf.zeros([1, TH, TW, 3]);
      var r = mod.execute(z);
      await r.data();
      tf.dispose([z, r]);
      return mod;
    })();
    modeloCache.catch(function () { modeloCache = null; });
    return modeloCache;
  }

  async function cargarImagen(bytes) {
    var u8;
    if (bytes instanceof Uint8Array) u8 = bytes;
    else if (bytes && bytes.data && Array.isArray(bytes.data)) u8 = new Uint8Array(bytes.data);
    else if (Array.isArray(bytes)) u8 = new Uint8Array(bytes);
    else if (bytes && typeof bytes.length === 'number') u8 = new Uint8Array(bytes);
    else throw new Error('bytes inválidos');
    var blob = new Blob([u8]);
    var url = URL.createObjectURL(blob);
    try {
      var img = new Image();
      await new Promise(function (res, rej) {
        img.onload = res;
        img.onerror = function () { rej(new Error('no se pudo decodificar la imagen')); };
        img.src = url;
      });
      return { img: img, url: url };
    } catch (e) {
      URL.revokeObjectURL(url);
      throw e;
    }
  }

  /* Devuelve el porcentaje de píxeles del área ÚTIL de la imagen que el
     modelo marca como texto. El canvas se rellena con gris #808080 en
     las bandas; el modelo rara vez marca gris plano como texto, pero
     igualmente dividimos por el área efectiva de la imagen (dw*dh)
     para no diluir el porcentaje con las bandas. */
  async function analizarImagen(bytes) {
    var cargada = await cargarImagen(bytes);
    try {
      var canvas = document.createElement('canvas');
      canvas.width = TW; canvas.height = TH;
      var cx = canvas.getContext('2d');
      cx.fillStyle = '#808080';
      cx.fillRect(0, 0, TW, TH);
      var sr = cargada.img.width / cargada.img.height, dr = TW / TH;
      var dw, dh, dx, dy;
      if (sr > dr) { dw = TW; dh = TW / sr; dx = 0; dy = (TH - dh) / 2; }
      else { dh = TH; dw = TH * sr; dy = 0; dx = (TW - dw) / 2; }
      cx.drawImage(cargada.img, dx, dy, dw, dh);

      var mod = await cargarModeloTexto();
      var tf = faceapi.tf;
      var prob = tf.tidy(function () {
        var x = tf.browser.fromPixels(canvas).toFloat().div(255);
        x = tf.reverse(x, -1);         // BGR
        x = x.sub(tf.tensor1d([0.485, 0.456, 0.406])).div(tf.tensor1d([0.229, 0.224, 0.225]));
        var y = mod.execute(x.expandDims(0));
        return y.reshape([TH, TW]);
      });
      var d = await prob.data();
      prob.dispose();

      /* v6.1: umbral de probabilidad bajado de 0.5 a 0.3 — el modelo
         da scores más bajos para tipografías gráficas (thumbnails de YouTube,
         textos de poster) que para subtítulos limpios. Con 0.5 se escapaban
         bastantes letras obvias. */
      var pxTexto = 0;
      var dx0 = Math.max(0, Math.floor(dx)), dx1 = Math.min(TW, Math.ceil(dx + dw));
      var dy0 = Math.max(0, Math.floor(dy)), dy1 = Math.min(TH, Math.ceil(dy + dh));
      for (var y = dy0; y < dy1; y++) {
        var fila = y * TW;
        for (var x2 = dx0; x2 < dx1; x2++) {
          if (d[fila + x2] > 0.2) pxTexto++;    // v6.2: 0.3 → 0.2 — más sensible a tipografías gráficas
        }
      }
      var areaUtil = Math.max(1, (dx1 - dx0) * (dy1 - dy0));
      var pct = (pxTexto / areaUtil) * 100;
      /* debug: lo logueamos para que Diego pueda ver si el modelo está vivo */
      try { console.log('[texto-imagen] pct=' + pct.toFixed(1) + '%'); } catch (e) {}
      return pct;
    } finally {
      URL.revokeObjectURL(cargada.url);
    }
  }

  /* v6.1: PRECARGAR el modelo al arrancar la ventana, para que la primera
     imagen analizada no espere ~1-2s y no se vaya al timeout. */
  setTimeout(function () {
    cargarModeloTexto().then(function () {
      try { console.log('[texto-imagen] modelo precargado y listo'); } catch (e) {}
    }).catch(function (e) {
      try { console.warn('[texto-imagen] fallo precargando modelo:', e && (e.message || e)); } catch (e2) {}
    });
  }, 2000);

  /* Escucha peticiones de main. */
  window.ClipCut.onDetectarTextoImagen(async function (datos) {
    if (!datos || !datos.id) return;
    try {
      var pct = await analizarImagen(datos.bytes);
      window.ClipCut.responderDetectarTexto(datos.id, pct);
    } catch (e) {
      /* En error devolvemos 0 → no se descarta (comportamiento seguro). */
      try { window.ClipCut.responderDetectarTexto(datos.id, 0); } catch (e2) {}
    }
  });
})();
