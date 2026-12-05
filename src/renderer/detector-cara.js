/* detector-cara.js — v10.16
 * Filtro ESTRICTO de rostro para el descargador de imágenes.
 *
 * Flujo:
 *   1. Main.js, al empezar una búsqueda, consulta Wikidata y obtiene la URL
 *      de la foto de referencia del personaje (propiedad P18 de Wikipedia).
 *   2. Main.js envía esa URL por IPC 'det-cara-ref-set'; este módulo la
 *      descarga, extrae el embedding de la cara con face-api y lo guarda
 *      en memoria.
 *   3. Para cada imagen candidata descargada, main.js envía los bytes por
 *      IPC 'det-cara-verificar'; este módulo detecta la cara más grande,
 *      calcula su embedding y lo compara contra la referencia. Devuelve
 *      la distancia (0 = idéntica, >1 = clarísimamente otra persona).
 *   4. Main.js decide con un umbral (ver UMBRAL_ESTRICTO abajo) si la
 *      imagen pasa o se descarta.
 *
 * Compatibilidad B&N: face-api extrae embeddings de la estructura facial,
 * no de los colores. Fotos en blanco y negro pasan igual que las de color.
 */
(function () {
  'use strict';

  if (!window.ClipCut || !window.ClipCut.onDetCaraRefSet || !window.ClipCut.onDetCaraVerificar) {
    console.warn('[detector-cara] preload sin bridges — abortando');
    return;
  }
  if (typeof faceapi === 'undefined') {
    console.warn('[detector-cara] face-api no está cargado — abortando');
    return;
  }

  var API = window.ClipCut;
  /* refActual: { url, descriptor: Float32Array(128), nombre } o null */
  var refActual = null;
  var cargandoRef = null;

  /* ---------- carga perezosa de los modelos de face-api --------------
     v10.16: usa el MISMO patrón que app.js (sagrado) — leer de
     window.MODELOS_ESCENAS, que es base64 pre-empaquetado. Si app.js ya
     cargó los modelos antes de nosotros, los reutilizamos automáticamente
     porque faceapi.nets.<name> es un singleton de módulo. */
  var modelosListos = null;
  function cargarModelos() {
    if (modelosListos) return modelosListos;
    modelosListos = (async function () {
      var tf = faceapi.tf;
      try { await tf.setBackend('webgl'); await tf.ready(); }
      catch (e) { await tf.setBackend('cpu'); await tf.ready(); }
      var M = window.MODELOS_ESCENAS;
      if (!M) throw new Error('MODELOS_ESCENAS no está cargado');
      async function red(nombre, neta) {
        /* si ya está cargado por app.js, saltar */
        if (neta.isLoaded) return;
        var d = M[nombre];
        if (!d || !d.bin || !d.manifest) throw new Error('falta modelo "' + nombre + '"');
        var bin = Uint8Array.from(atob(d.bin), function (c) { return c.charCodeAt(0); }).buffer;
        var mapa = tf.io.decodeWeights(bin, d.manifest[0].weights);
        await neta.loadFromWeightMap(mapa);
      }
      await red('tiny', faceapi.nets.tinyFaceDetector);
      await red('marcas', faceapi.nets.faceLandmark68Net);
      await red('firma', faceapi.nets.faceRecognitionNet);
      console.log('[detector-cara] modelos face-api listos (backend=' + tf.getBackend() + ')');
      return true;
    })();
    modelosListos.catch(function (e) {
      console.warn('[detector-cara] fallo cargando modelos:', e && e.message);
      modelosListos = null;
    });
    return modelosListos;
  }

  /* ---------- carga de imagen desde bytes o URL ---------- */
  async function imgDeBytes(bytes) {
    var u8 = bytes instanceof Uint8Array ? bytes
      : (bytes && bytes.data ? new Uint8Array(bytes.data) : new Uint8Array(bytes));
    var blob = new Blob([u8]);
    var url = URL.createObjectURL(blob);
    try {
      var img = new Image();
      await new Promise(function (res, rej) {
        img.onload = res;
        img.onerror = function () { rej(new Error('no se pudo decodificar')); };
        img.src = url;
      });
      return { img: img, revoke: function () { URL.revokeObjectURL(url); } };
    } catch (e) {
      URL.revokeObjectURL(url);
      throw e;
    }
  }
  async function imgDeURL(url) {
    var r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    var b = await r.blob();
    var u = URL.createObjectURL(b);
    try {
      var img = new Image();
      img.crossOrigin = 'anonymous';
      await new Promise(function (res, rej) {
        img.onload = res;
        img.onerror = function () { rej(new Error('no se pudo decodificar la URL de referencia')); };
        img.src = u;
      });
      return { img: img, revoke: function () { URL.revokeObjectURL(u); } };
    } catch (e) {
      URL.revokeObjectURL(u);
      throw e;
    }
  }

  /* ---------- extracción del embedding de la cara principal ---------- */
  async function embeddingCaraPrincipal(img) {
    var opc = new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.4 });
    var caras = await faceapi.detectAllFaces(img, opc)
      .withFaceLandmarks(true)
      .withFaceDescriptors();
    if (!caras || !caras.length) return null;
    /* la cara más grande = probablemente el protagonista */
    caras.sort(function (a, b) {
      var ba = a.detection.box, bb = b.detection.box;
      return (bb.width * bb.height) - (ba.width * ba.height);
    });
    return { descriptor: caras[0].descriptor, cuantasCaras: caras.length };
  }

  function distanciaEuclid(a, b) {
    if (!a || !b || a.length !== b.length) return Infinity;
    var s = 0;
    for (var i = 0; i < a.length; i++) {
      var d = a[i] - b[i];
      s += d * d;
    }
    return Math.sqrt(s);
  }

  /* ---------- cargar referencia (una vez por búsqueda) ---------- */
  async function cargarReferencia(url, nombre) {
    try {
      await cargarModelos();
      if (!url) {
        refActual = null;
        return { ok: false, motivo: 'sin URL de referencia' };
      }
      var h = await imgDeURL(url);
      try {
        var emb = await embeddingCaraPrincipal(h.img);
        if (!emb) {
          refActual = null;
          return { ok: false, motivo: 'la foto de referencia no tiene cara detectable' };
        }
        refActual = { url: url, descriptor: emb.descriptor, nombre: nombre || '' };
        console.log('[detector-cara] referencia cargada: ' + (nombre || url));
        return { ok: true, nombre: nombre || '' };
      } finally { h.revoke(); }
    } catch (e) {
      refActual = null;
      return { ok: false, motivo: (e && e.message) || String(e) };
    }
  }

  /* ---------- verificar una imagen candidata ---------- */
  async function verificar(bytes) {
    if (!refActual) return { dist: 0, saltado: true, motivo: 'sin referencia (no se filtra)' };
    try {
      await cargarModelos();
      var h = await imgDeBytes(bytes);
      try {
        var emb = await embeddingCaraPrincipal(h.img);
        if (!emb) return { dist: 99, saltado: false, motivo: 'sin cara', caras: 0 };
        var d = distanciaEuclid(emb.descriptor, refActual.descriptor);
        return { dist: Math.round(d * 1000) / 1000, saltado: false, caras: emb.cuantasCaras };
      } finally { h.revoke(); }
    } catch (e) {
      return { dist: 0, saltado: true, motivo: 'error (no se filtra): ' + ((e && e.message) || e) };
    }
  }

  /* ---------- enganche IPC con main.js ---------- */
  API.onDetCaraRefSet(async function (datos) {
    var r = await cargarReferencia(datos && datos.url, datos && datos.nombre);
    try { API.responderDetCaraRef(r.ok, r.motivo || r.nombre || ''); } catch (e) {}
  });

  API.onDetCaraVerificar(async function (datos) {
    if (!datos || !datos.id) return;
    var r = await verificar(datos.bytes);
    try { API.responderDetCaraVerificar(datos.id, r.dist, r); } catch (e) {}
  });

  console.log('[detector-cara] listo (face-api activo)');
})();
