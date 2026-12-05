/* puente-electron.js — v4.8
 * Puente entre la UI del Editor de clips (editor-de-clips.html, probada al 100
 * en navegador) y los servicios de Electron (fs vía IPC con main.js).
 *
 * Objetivos:
 *  - No tocar la lógica del editor. Solo le damos:
 *      (a) un showDirectoryPicker falso que devuelve un handle con la MISMA
 *          interfaz que File System Access API (getDirectoryHandle,
 *          getFileHandle, createWritable, write, close, etc.).
 *      (b) carga automática del material cuando venimos de ClipCut.
 *      (c) carpeta de salida ya fijada: Descargas\{ARTISTA}_FINAL.
 *  - El botón "Reutilizar" renombrado funciona así cuando se abre con
 *    modo=reutilizar: aparece un número de fotos; al pulsar el botón se abre
 *    el diálogo de carpeta, se elige la carpeta de material, el programa
 *    toma TODAS las imágenes al azar hasta esa cuenta + el vídeo recortado
 *    que haya ahí dentro, y arranca la UI con eso cargado.
 *
 * Convenciones:
 *  - window.CC_INFO = { artista, modo, materialRuta, salidaRuta }
 *  - window.CC_debug: para inspección manual.
 */
(function () {
  'use strict';

  if (!window.ClipCut || !window.ClipCut.editorListarCarpeta) {
    console.error('[puente] ClipCut bridge no disponible — ¿preload fallo?');
    return;
  }

  var API = window.ClipCut;

  /* DIAG v11.2d: log a Descargas\clipcut_diag.txt (no cambia comportamiento). */
  window.CC_diag = function (m) { try { if (API && API.diagLog) API.diagLog(String(m)); } catch (e) {} };
  window.CC_diag('--- puente cargado. bridge=' + (!!window.ClipCut) + ' listarCarpeta=' + (!!(window.ClipCut && window.ClipCut.editorListarCarpeta)) + ' ---');

  /* ------------- parsea parámetros ?artista=&modo=... ----------------- */
  function paramsURL() {
    var p = new URLSearchParams(location.search);
    return {
      artista: (p.get('artista') || '').trim(),
      modo: (p.get('modo') || 'paso-final').trim(),         // 'paso-final' | 'reutilizar'
      materialRuta: (p.get('material') || '').trim(),
      salidaRuta: (p.get('salida') || '').trim(),
      maxFotos: parseInt(p.get('maxFotos') || '0', 10) || 0
    };
  }
  window.CC_INFO = paramsURL();
  window.CC_debug = { paramsURL: paramsURL };

  /* ============================================================
     v10.20: OVERRIDE de showDirectoryPicker — ESTE es el fix real.
     El editor standalone carga el material con su camino NATIVO:
        showDirectoryPicker() -> recorrerHandle(dir) -> dir.values()
     Ese camino procesa el video perfecto (probado: 58 trozos).
     Antes el puente lo bypasseaba inyectando File en #entrada-archivos,
     un camino de respaldo que NO demuxea bien el video (0 trozos).
     Ahora devolvemos nuestro handle de Node (con values()) sin mostrar
     ningún diálogo, segun el id que pide el editor:
        'clips-entrada'   -> carpeta de material
        'clips-salida'    -> carpeta donde guardar
        'clips-reutilizar'-> carpeta que el usuario elija por diálogo real
     DEBE instalarse ANTES de arranca() del editor, porque arranca() hace
     E.modoEscritura = window.showDirectoryPicker ? 'carpeta' : 'zip'. */
  var _rutasPicker = {};   /* id -> ruta en disco */
  (function instalarPickerFalso() {
    window.showDirectoryPicker = async function (opts) {
      var id = (opts && opts.id) || '';
      var ruta = _rutasPicker[id];
      if (ruta) return hacerDirHandle(ruta, nombreDeRuta(ruta));
      /* id sin ruta preparada (ej. reutilizar): abrimos diálogo real por IPC */
      var sel = await API.editorElegirCarpeta();
      if (!sel) {
        var err = new Error('El usuario canceló');
        err.name = 'AbortError';
        throw err;
      }
      return hacerDirHandle(sel, nombreDeRuta(sel));
    };
  })();

  /* ------------- utilidades ------------------------------------------- */
  function sepa(ruta) {
    /* el separador que use la ruta: barra invertida en Windows, normal en el resto */
    if (!ruta) return '\\';
    return (ruta.indexOf('\\') >= 0 && ruta.indexOf('/') < 0) ? '\\' : (ruta.indexOf('/') >= 0 ? '/' : '\\');
  }
  function unir(a, b) {
    if (!a) return b;
    if (!b) return a;
    var s = sepa(a);
    if (a.charAt(a.length - 1) === '/' || a.charAt(a.length - 1) === '\\') return a + b;
    return a + s + b;
  }
  function nombreDeRuta(ruta) {
    if (!ruta) return '';
    var i = Math.max(ruta.lastIndexOf('/'), ruta.lastIndexOf('\\'));
    return i >= 0 ? ruta.substr(i + 1) : ruta;
  }
  var VIDEO_RX = /\.(mp4|m4v|mov|qt|webm|mkv|avi|m2ts|mts|ts|3gp|3g2|ogv|ogm|wmv|flv|mpe?g|divx|vob|asf|rm|mxf)$/i;
  var IMAGEN_RX = /\.(jpe?g|jfif|png|webp|gif|bmp|avif|heic|heif|tiff?|ico)$/i;

  function mimePorNombre(n) {
    if (/\.(mp4|m4v)$/i.test(n)) return 'video/mp4';
    if (/\.mov$/i.test(n)) return 'video/quicktime';
    if (/\.webm$/i.test(n)) return 'video/webm';
    if (/\.mkv$/i.test(n)) return 'video/x-matroska';
    if (/\.avi$/i.test(n)) return 'video/x-msvideo';
    if (/\.(jpe?g|jfif)$/i.test(n)) return 'image/jpeg';
    if (/\.png$/i.test(n)) return 'image/png';
    if (/\.webp$/i.test(n)) return 'image/webp';
    if (/\.gif$/i.test(n)) return 'image/gif';
    if (/\.bmp$/i.test(n)) return 'image/bmp';
    if (/\.avif$/i.test(n)) return 'image/avif';
    if (/\.heic$/i.test(n)) return 'image/heic';
    if (/\.heif$/i.test(n)) return 'image/heif';
    if (/\.tiff?$/i.test(n)) return 'image/tiff';
    return 'application/octet-stream';
  }

  /* v10.19: REVERT del fetch de v10.18.
     En v10.18 use fetch('file://') pensando que seria mas rapido que IPC,
     pero Electron devolvio el video como blob vacio en algunos casos sin
     dar error. Resultado: File de 0 bytes, el editor lo detectaba como
     video pero al abrirlo fallaba y lo trataba como si no existiera.
     Vuelta a IPC puro. La velocidad se recupera con la carga PARALELA
     que si funciona (v10.18 tambien la agrego, se mantiene). */
  /* v10.21: CACHÉ + PREFETCH PARALELO para recuperar la velocidad del
     standalone. El editor pide los archivos con getFile() UNO POR UNO en
     secuencia (su recorrerHandle hace await por cada uno). Si cada await
     dispara un IPC nuevo, el video de 45MB + 10 fotos tardan en serie.
     Solución: apenas se conoce la carpeta, precargamos TODOS los archivos
     en PARALELO (6 a la vez) en este caché. Cuando el editor llame getFile,
     el byte ya está (o casi) listo y responde al instante. */
  var _cacheBytes = {};   /* ruta -> Promise<Uint8Array> */
  function leerBytesCacheado(ruta) {
    if (!_cacheBytes[ruta]) {
      _cacheBytes[ruta] = (async function () {
        var buf = await API.editorLeerArchivoBytes(ruta);
        if (buf instanceof Uint8Array) return buf;
        if (buf && buf.data && Array.isArray(buf.data)) return new Uint8Array(buf.data);
        return new Uint8Array(buf);
      })();
      _cacheBytes[ruta].catch(function () { delete _cacheBytes[ruta]; });
    }
    return _cacheBytes[ruta];
  }
  /* Precarga en paralelo (bloques de 6) todos los archivos de una carpeta. */
  function precargarCarpeta(ruta) {
    API.editorListarCarpeta(ruta).then(function (items) {
      var CONC = 6, idx = 0, activos = 0;
      function lanzar() {
        while (activos < CONC && idx < items.length) {
          var it = items[idx++];
          activos++;
          leerBytesCacheado(it.ruta).then(function () { activos--; lanzar(); },
                                          function () { activos--; lanzar(); });
        }
      }
      lanzar();
    }).catch(function () {});
  }
  async function leerArchivoComoFile(ruta) {
    var nom = nombreDeRuta(ruta);
    var mime = mimePorNombre(nom);
    /* v11.3: archivos GRANDES (p.ej. un video crudo de 2.9 GB) se leen por
       TROZOS. Node no puede leer de un tiron >2 GiB; ademas un solo Uint8Array
       gigante no cabe. Leemos en pedazos y armamos un File/Blob, que Chromium
       respalda en disco (no en RAM). Asi el paso final acepta videos grandes. */
    var tam = -1;
    try { if (API.editorArchivoTamano) tam = await API.editorArchivoTamano(ruta); } catch (e) { tam = -1; }
    var UMBRAL = 512 * 1024 * 1024;   // > 512 MiB -> por trozos
    if (tam > UMBRAL && API.editorLeerChunk) {
      var CHUNK = 200 * 1024 * 1024;
      var partes = [];
      for (var off = 0; off < tam; off += CHUNK) {
        var len = Math.min(CHUNK, tam - off);
        var buf = await API.editorLeerChunk(ruta, off, len);
        partes.push(buf instanceof Uint8Array ? buf : new Uint8Array(buf.buffer || buf));
        try { estado('Cargando video grande... ' + Math.min(100, Math.round((off + len) / tam * 100)) + '%'); } catch (e) {}
      }
      try { window.CC_diag && window.CC_diag('leerArchivoComoFile GRANDE ok: ' + nom + ' tam=' + tam + ' trozos=' + partes.length); } catch (e) {}
      return new File(partes, nom, { type: mime, lastModified: Date.now() });
    }
    var uint8 = await leerBytesCacheado(ruta);
    var f = new File([uint8], nom, { type: mime, lastModified: Date.now() });
    /* el File ya tiene su propia copia: soltamos el caché para no duplicar RAM */
    delete _cacheBytes[ruta];
    return f;
  }

  /* ------------- Handles tipo File System Access API -------------------
     El editor usa:
       - dir.getFileHandle(nombre, {create:true})
       - fh.createWritable()
       - w.write(blob|Uint8Array)
       - w.close()
     Para la lectura solo del material, directamente alimentamos los File
     objects al input #entrada-archivos, así que no hace falta imitar
     recorrerHandle(). ------------------------------------------------- */
  function hacerDirHandle(ruta, nombre) {
    var h = {
      kind: 'directory',
      name: nombre || nombreDeRuta(ruta),
      _ruta: ruta,
      async getDirectoryHandle(nom, opts) {
        var sub = unir(ruta, nom);
        if (opts && opts.create) {
          try { await API.editorCrearCarpeta(sub); } catch (e) {}
        }
        return hacerDirHandle(sub, nom);
      },
      async getFileHandle(nom, opts) {
        var sub = unir(ruta, nom);
        return hacerFileHandle(sub, nom);
      },
      /* v10.20: iterador values() — IMPRESCINDIBLE para que el editor use su
         camino NATIVO recorrerHandle(dir) con "for await (var e of dir.values())".
         Ese es el camino que funciona en el navegador standalone. Antes el
         puente no lo tenía y por eso cargaba por #entrada-archivos (camino roto
         que no procesaba bien el video). */
      async *values() {
        var items = [];
        try { items = await API.editorListarCarpeta(ruta); } catch (e) { items = []; }
        for (var i = 0; i < items.length; i++) {
          var it = items[i];
          /* editorListarCarpeta sólo devuelve archivos (isFile). Cada uno es
             un fileHandle con .kind='file', .name y .getFile(). */
          yield hacerFileHandle(it.ruta, it.nombre);
        }
      },
      /* entries() por si el editor lo usara en otra parte */
      async *entries() {
        for await (var fh of h.values()) { yield [fh.name, fh]; }
      },
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; }
    };
    return h;
  }
  function hacerFileHandle(ruta, nombre) {
    return {
      kind: 'file',
      name: nombre || nombreDeRuta(ruta),
      _ruta: ruta,
      async createWritable() {
        var trozos = [];
        return {
          async write(data) {
            var bytes;
            if (data == null) return;
            if (data instanceof Uint8Array) bytes = data;
            else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
            else if (data && typeof data.arrayBuffer === 'function') bytes = new Uint8Array(await data.arrayBuffer());
            else if (typeof data === 'string') bytes = new TextEncoder().encode(data);
            else if (data && data.type === 'write' && data.data != null) {
              /* protocolo "write command" de File System Access */
              if (data.data instanceof Uint8Array) bytes = data.data;
              else if (data.data instanceof ArrayBuffer) bytes = new Uint8Array(data.data);
              else if (data.data && typeof data.data.arrayBuffer === 'function') bytes = new Uint8Array(await data.data.arrayBuffer());
              else if (typeof data.data === 'string') bytes = new TextEncoder().encode(data.data);
            }
            if (bytes && bytes.length) trozos.push(bytes);
          },
          async close() {
            var total = 0;
            for (var i = 0; i < trozos.length; i++) total += trozos[i].length;
            var out = new Uint8Array(total);
            var off = 0;
            for (var j = 0; j < trozos.length; j++) { out.set(trozos[j], off); off += trozos[j].length; }
            await API.editorEscribirArchivoBytes(ruta, out);
            trozos.length = 0;
          },
          async abort() { trozos.length = 0; }
        };
      },
      async getFile() {
        return leerArchivoComoFile(ruta);
      }
    };
  }

  /* ------------- Material: enumera carpeta y arma lista de File ------- */
  async function cargarMaterialDesdeRuta(ruta, info) {
    /* info opcional: { soloVideo:bool, maxFotos:number } */
    info = info || {};
    var items = await API.editorListarCarpeta(ruta);  // [{nombre, ruta, tipo}]
    var videos = items.filter(function (x) { return VIDEO_RX.test(x.nombre); });
    var imagenes = items.filter(function (x) { return IMAGEN_RX.test(x.nombre); });

    if (info.maxFotos > 0 && imagenes.length > info.maxFotos) {
      /* mezcla y recorta a maxFotos */
      imagenes = mezclar(imagenes).slice(0, info.maxFotos);
    }
    var elegidos = videos.concat(imagenes);
    /* v10.18: carga PARALELA en bloques. Antes v10.17: for+await secuencial,
       30 archivos × ~300 ms = 9 s mínimo. Ahora: bloques de 6 en paralelo,
       se completa en ~2 s. */
    var CONCURRENCIA = 6;
    var files = [];
    var hechos = 0;
    for (var i = 0; i < elegidos.length; i += CONCURRENCIA) {
      var bloque = elegidos.slice(i, i + CONCURRENCIA);
      var resultados = await Promise.all(bloque.map(function (it) {
        return leerArchivoComoFile(it.ruta).then(function (f) {
          /* v10.19: un File de 0 bytes es peor que ninguno — lo descartamos
             y avisamos, así no le damos al editor un video "fantasma". */
          if (!f || !f.size) {
            console.warn('[puente] archivo VACÍO (0 bytes), descartado:', it.ruta);
            return null;
          }
          return f;
        }).catch(function (e) {
          console.warn('[puente] no he podido leer', it.ruta, e && e.message);
          return null;
        });
      }));
      for (var k = 0; k < resultados.length; k++) {
        if (resultados[k]) files.push(resultados[k]);
      }
      hechos += bloque.length;
      try { estado('Cargando material... ' + Math.min(hechos, elegidos.length) + '/' + elegidos.length); } catch (e) {}
    }
    return { files: files, nombreCarpeta: nombreDeRuta(ruta), ruta: ruta };
  }
  function mezclar(a) {
    a = a.slice();
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }

  /* ------------- Entregamos la lista de archivos al editor ------------
     El editor escucha el "change" en #entrada-archivos. Haciendo
     Object.defineProperty sobre .files y disparando el evento,
     funciona sin tocar su código. */
  function entregarAlEditor(files, nombreCarpeta) {
    var inp = document.getElementById('entrada-archivos');
    if (!inp) { console.warn('[puente] falta #entrada-archivos'); return; }
    /* Construye un DataTransfer con los files para asignarlo a input.files.
       Chromium acepta DataTransfer.items.add(File). */
    try {
      var dt = new DataTransfer();
      for (var i = 0; i < files.length; i++) dt.items.add(files[i]);
      inp.files = dt.files;
    } catch (e) {
      /* fallback: redefinir la propiedad .files con un objeto FileList-like.
         No todos los navegadores lo aceptan; en Electron 34 sí. */
      try {
        var lista = Object.assign(files, {
          item: function (k) { return files[k] || null; }
        });
        Object.defineProperty(inp, 'files', { value: lista, configurable: true });
      } catch (e2) {
        console.error('[puente] no he podido meter los archivos al input', e2);
      }
    }
    /* opcional: en los primeros archivos aniadir webkitRelativePath simulando la carpeta */
    try {
      for (var k = 0; k < files.length; k++) {
        if (!files[k].webkitRelativePath) {
          Object.defineProperty(files[k], 'webkitRelativePath', { value: (nombreCarpeta || '') + '/' + files[k].name, configurable: true });
        }
      }
    } catch (e) {}
    /* dispara change — el listener del editor recoge files y llama a cargarLista */
    inp.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function slugArtista(nombre) {
    /* Mismo criterio que v4.7 para la carpeta de material: UPPERCASE sin
       acentos ni espacios, para que {artista}_material y {artista}_FINAL
       se vean como pareja. */
    var base = (nombre || '').toUpperCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[\\/:*?"<>|]+/g, ' ')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '');
    return base || 'ARTISTA';
  }

  /* ------------- Fija la salida: Descargas\{artista}_FINAL ------------ */
  async function fijarSalida(artista) {
    var E = window.EditorDebug;
    if (!E) return;
    var descargas = await API.editorRutaDescargas();
    var subnom = slugArtista(artista) + '_FINAL';
    var rutaFinal = unir(descargas, subnom);
    try { await API.editorCrearCarpeta(rutaFinal); } catch (e) {}
    /* El editor hará E.salidaDir.getDirectoryHandle(E.salidaNombre, {create:true}),
       así que E.salidaDir debe ser el padre (Descargas) y E.salidaNombre la
       subcarpeta (artista_FINAL). Hacemos exactamente eso. */
    E.salidaDir = hacerDirHandle(descargas, nombreDeRuta(descargas));
    E.salidaNombre = subnom;
    E.modoEscritura = 'carpeta';
    window.CC_diag('fijarSalida OK: artista="' + artista + '" rutaFinal="' + rutaFinal + '" modo=carpeta salidaDir=' + (!!E.salidaDir));
    var txt = document.getElementById('resumen-salida');
    if (txt) txt.textContent = '«' + rutaFinal + '»';
    var inpNom = document.getElementById('nombre-carpeta');
    if (inpNom) inpNom.value = subnom;
    /* ocultamos el picker ya que es automática */
    var paso3c = document.getElementById('paso-3-carpeta');
    if (paso3c) paso3c.hidden = true;
    var paso3z = document.getElementById('paso-3-zip');
    if (paso3z) paso3z.hidden = true;
    /* mensaje discreto */
    var cab = document.querySelector('#paso-3 h2');
    if (cab && !document.getElementById('cc-auto-salida')) {
      var p = document.createElement('p');
      p.id = 'cc-auto-salida';
      p.className = 'detalle';
      p.textContent = 'Se guardará automáticamente en: ' + rutaFinal;
      cab.parentNode.insertBefore(p, cab.nextSibling);
    }
    return rutaFinal;
  }

  /* ------------- Hook para arrancar según el modo --------------------- */
  async function arrancarSegunModo() {
    var info = window.CC_INFO;
    /* Esperamos a que arranca() del editor haya corrido para tener EditorDebug. */
    for (var intentos = 0; intentos < 60; intentos++) {
      if (window.EditorDebug) break;
      await new Promise(function (r) { setTimeout(r, 50); });
    }
    if (!window.EditorDebug) { console.error('[puente] EditorDebug no apareció'); return; }

    /* Fijamos salida siempre */
    await fijarSalida(info.artista);

    /* Botones Impulsar/Cancelar: desocultos solo durante proceso.
       El editor los administra. No tocamos. */

    if (info.modo === 'paso-final' && info.materialRuta) {
      /* v10.24: SOLO preparamos la ruta para el id 'clips-entrada'. NO
         cargamos aquí.
         Por qué: antes esto hacía una carga EAGER al abrir el editor y,
         cuando luego el auto-proceder disparaba su propia carga, el material
         (vídeo de 211 MB + fotos) se leía DOS VECES por el puente -> el doble
         de lento. La carga pasa a ser ÚNICA:
           · AUTO ON  -> la hace procederAutomatico() cuando terminan los 2 pasos.
           · AUTO OFF -> la hace el botón "Elegir la carpeta" (manual, que Diego
             ya confirmó rápido como el original) o pedirRecarga() al terminar
             los pasos.
         Como la ruta ya queda apuntada en _rutasPicker, pulsar "Elegir la
         carpeta" carga al instante sin diálogo. */
      _rutasPicker['clips-entrada'] = info.materialRuta;
      estado('Material listo: «' + nombreDeRuta(info.materialRuta) + '». Marca «Proceder automático» o pulsa «Elegir la carpeta».');
    } else if (info.modo === 'reutilizar') {
      /* Flujo REUTILIZAR: muestra la caja de "cuántas fotos", y el botón
         "Reutilizar" (ya renombrado) hace el flujo nuevo. */
      prepararReutilizar();
    } else {
      /* Modo libre (abierto directo): deja al usuario pulsar los botones. */
      prepararReutilizar();
    }
  }

  /* v10.20: dispara el botón nativo #btn-entrada para que el editor cargue
     el material por su propio recorrerHandle (camino probado standalone). */
  var _ultimoClickNativo = 0;
  function cargarMaterialNativo() {
    var btn = document.getElementById('btn-entrada');
    if (!btn) {
      estado('No encuentro el botón de carga del editor.');
      return;
    }
    /* v10.22: GUARDA anti-doble-disparo. arrancarSegunModo() y el mensaje
       'recargarMaterial' del padre pueden pedir la carga casi a la vez; dos
       clicks lanzan dos elegirEntrada() concurrentes que se pisan el estado
       del editor y producen 0 trozos. Ignoramos un segundo click en <2 s. */
    var ahora = Date.now();
    if (ahora - _ultimoClickNativo < 2000) return;
    _ultimoClickNativo = ahora;
    /* v10.22: QUITADA la precarga paralela de v10.21. Era la causa real del
       "0 trozos de vídeo": precargarCarpeta() leía TODOS los archivos (el
       vídeo de 211 MB + 137 imágenes) por IPC en paralelo justo mientras el
       editor medía la duración del vídeo con <video preload=metadata> (que
       tiene timeout de 8 s). La tormenta de IPC/CPU hacía que metadata no
       cargara a tiempo -> duración 0 -> el vídeo era rechazado. El camino
       MANUAL no precarga nada y va rápido; replicamos eso: carga on-demand.
       El id 'clips-entrada' ya quedó apuntado en _rutasPicker. El click
       lanza elegirEntrada() -> showDirectoryPicker (nuestro) -> recorrerHandle. */
    btn.click();
  }

  function prepararReutilizar() {
    /* Mostramos la caja de cantidad de fotos */
    var caja = document.getElementById('cc-reutilizar-caja');
    if (caja) caja.hidden = false;
    var txt = document.getElementById('texto-reutilizar');
    if (txt) txt.textContent = 'Elige una carpeta de material tuya. El vídeo recortado se añade siempre; indica cuántas fotos al azar quieres de ahí.';
    /* Sustituimos el handler del botón: no delegamos al flujo original. */
    var btn = document.getElementById('btn-reutilizar');
    if (!btn) return;
    /* Clonamos el nodo para quitar los listeners añadidos por arranca(). */
    var nuevo = btn.cloneNode(true);
    btn.parentNode.replaceChild(nuevo, btn);
    nuevo.addEventListener('click', manejadorReutilizar);
  }

  async function manejadorReutilizar() {
    var fotos = parseInt((document.getElementById('cc-reutilizar-fotos') || {}).value || '0', 10) || 0;
    var sel = await API.editorElegirCarpeta();
    if (!sel) return;
    /* Infiere nombre de artista del nombre de la carpeta (quita _material si lo tiene). */
    var nom = nombreDeRuta(sel).replace(/_material$/i, '').trim() || 'clips';
    /* Re-fijamos salida con el nuevo artista */
    window.CC_INFO.artista = nom;
    await fijarSalida(nom);
    /* Carga: N fotos al azar + todos los vídeos */
    var btn = document.getElementById('btn-reutilizar');
    if (btn) { btn.disabled = true; btn.textContent = 'Cargando…'; }
    estado('Leyendo «' + nombreDeRuta(sel) + '»…');
    try {
      var cargado = await cargarMaterialDesdeRuta(sel, { maxFotos: fotos });
      entregarAlEditor(cargado.files, cargado.nombreCarpeta);
      var resumen = document.getElementById('resumen-reutilizar');
      if (resumen) resumen.textContent = 'Carpeta: «' + cargado.nombreCarpeta + '» — se usarán hasta ' + fotos + ' fotos al azar';
      estado('');
    } catch (e) {
      estado('No he podido leer la carpeta: ' + (e.message || e));
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Reutilizar'; }
    }
  }

  function estado(txt) {
    var est = document.getElementById('estado');
    if (est) est.textContent = txt || '';
    var sub = document.getElementById('subestado');
    if (sub && !txt) sub.textContent = '';
  }

  /* ------------- v4.10: barra amarilla / verde + TERMINADO ------------
     Diego quiere: línea amarilla mientras procesa (no azul/morada), y al
     terminar verde con check y la palabra TERMINADO. Lo hacemos sin
     tocar el app.js del editor: solo inyectamos CSS y vigilamos cuándo
     aparece el #informe. */
  function inyectarEstilosProgreso() {
    if (document.getElementById('cc-estilos-progreso')) return;
    var s = document.createElement('style');
    s.id = 'cc-estilos-progreso';
    s.textContent = ''
      + '/* Barra en amarillo mientras hay trabajo */\n'
      + '#progreso progress { accent-color:#e8c74a !important; height:12px !important; border-radius:6px; overflow:hidden; }\n'
      + '#progreso progress::-webkit-progress-bar { background:#1d1530; border-radius:6px; }\n'
      + '#progreso progress::-webkit-progress-value { background:#e8c74a !important; transition:width .25s linear, background-color .3s; border-radius:6px; }\n'
      + '#progreso progress::-moz-progress-bar { background:#e8c74a !important; border-radius:6px; }\n'
      + '/* Cuando ha terminado bien, verde + check en el titular */\n'
      + '#progreso.cc-terminado progress { accent-color:#43c06e !important; }\n'
      + '#progreso.cc-terminado progress::-webkit-progress-value { background:#43c06e !important; }\n'
      + '#progreso.cc-terminado progress::-moz-progress-bar { background:#43c06e !important; }\n'
      + '#informe-titulo.cc-ok::before { content:"\\2714  "; color:#43c06e; font-weight:900; }\n'
      + '#informe-titulo.cc-ok { color:#43c06e; }\n';
    document.head.appendChild(s);
  }

  /* ------------- v10.13: tema GAMER DARK global para el editor ---------
     Diego: "QUE LA INTERFAZ GAMER ESTÉ TAMBIÉN EN TODO ABSOLUTAMENTE".
     Inyectamos CSS que sobreescribe los colores y la tipografía del
     editor para que combine con el chrome de ClipCut.
     - Fondo casi negro con grid HUD
     - Verde neón #00ffaa como acento primario
     - Cyan #00aaff como acento alternativo
     - Magenta #ff00aa como alerta
     - Consolas monoespaciada en títulos y botones
     - Botón principal con glow + gradiente + pulso al estar activo
     - Inputs con borde teal apagado, focus con glow verde
     - CERO cambios al editor.html — solo CSS por encima */
  function inyectarTemaGamer() {
    if (document.getElementById('cc-tema-gamer')) return;
    var s = document.createElement('style');
    s.id = 'cc-tema-gamer';
    s.textContent = [
      ':root {',
      '  --cc-fondo:#06080c; --cc-fondo2:#0a0f14;',
      '  --cc-caja:#0d1218; --cc-linea:#1a3340;',
      '  --cc-texto:#d8e4e8; --cc-suave:#6a8080;',
      '  --cc-neon:#00ffaa; --cc-cyan:#00aaff; --cc-rosa:#ff00aa;',
      '  --cc-mono:Consolas,Monaco,"Fira Code",monospace;',
      '}',
      'html, body {',
      '  background:linear-gradient(180deg,var(--cc-fondo) 0%,var(--cc-fondo2) 100%) !important;',
      '  color:var(--cc-texto) !important;',
      '  font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif !important;',
      '}',
      /* grid HUD muy sutil */
      'body::before {',
      '  content:""; position:fixed; inset:0; pointer-events:none; z-index:0;',
      '  background-image:',
      '    linear-gradient(rgba(0,255,170,0.025) 1px, transparent 1px),',
      '    linear-gradient(90deg, rgba(0,255,170,0.025) 1px, transparent 1px);',
      '  background-size:28px 28px;',
      '}',
      'body > * { position:relative; z-index:1; }',
      /* títulos */
      'h1, h2, h3 {',
      '  font-family:var(--cc-mono) !important;',
      '  text-transform:uppercase; letter-spacing:2px;',
      '  color:var(--cc-texto) !important;',
      '}',
      'h1 { color:var(--cc-neon) !important; text-shadow:0 0 10px rgba(0,255,170,0.4); }',
      /* tarjetas / secciones */
      '.tarjeta, section, .card, .caja, .seccion {',
      '  background:',
      '    linear-gradient(180deg, rgba(0,255,170,0.02) 0%, transparent 60%),',
      '    var(--cc-caja) !important;',
      '  border:1px solid var(--cc-linea) !important;',
      '  border-radius:10px !important;',
      '  box-shadow:0 0 0 1px rgba(0,255,170,0.03) inset !important;',
      '  color:var(--cc-texto) !important;',
      '}',
      /* numeración de pasos (si existe) */
      '.num, .n-paso, .step-num {',
      '  background:linear-gradient(135deg,var(--cc-neon) 0%,var(--cc-cyan) 100%) !important;',
      '  color:#000 !important;',
      '  font-family:var(--cc-mono) !important;',
      '  font-weight:900 !important;',
      '  box-shadow:0 0 8px rgba(0,255,170,0.3);',
      '}',
      /* inputs y textareas */
      'input[type=text], input[type=number], input[type=search], input[type=email], input[type=url], select, textarea {',
      '  background:#02050a !important;',
      '  color:var(--cc-texto) !important;',
      '  border:1px solid var(--cc-linea) !important;',
      '  border-radius:5px !important;',
      '  font-family:var(--cc-mono) !important;',
      '}',
      'input:focus, select:focus, textarea:focus {',
      '  border-color:var(--cc-neon) !important;',
      '  outline:none !important;',
      '  box-shadow:0 0 0 2px rgba(0,255,170,0.15), 0 0 12px rgba(0,255,170,0.2) !important;',
      '}',
      /* ranges / sliders */
      'input[type=range] { accent-color:var(--cc-neon) !important; }',
      /* checkboxes y radios */
      'input[type=checkbox], input[type=radio] { accent-color:var(--cc-neon) !important; }',
      /* labels, pequeños */
      'label, .campo, .ayuda, .sub, small, .detalle {',
      '  color:var(--cc-texto) !important;',
      '  font-family:system-ui,-apple-system,"Segoe UI",sans-serif;',
      '}',
      '.ayuda, small, .detalle, .sub { color:var(--cc-suave) !important; }',
      /* botón principal (incluye btn-empezar) */
      'button.principal, .principal, button.primary {',
      '  background:linear-gradient(135deg,var(--cc-neon) 0%,#00d890 50%,var(--cc-cyan) 100%) !important;',
      '  color:#000 !important;',
      '  border:1px solid var(--cc-neon) !important;',
      '  border-radius:5px !important;',
      '  font-family:var(--cc-mono) !important;',
      '  font-weight:900 !important;',
      '  letter-spacing:2px !important;',
      '  text-transform:uppercase !important;',
      '  box-shadow:0 0 0 1px rgba(0,255,170,0.3) inset, 0 0 12px rgba(0,255,170,0.3) !important;',
      '  transition:all .15s ease;',
      '}',
      'button.principal:not(:disabled):hover, .principal:not(:disabled):hover {',
      '  filter:brightness(1.15);',
      '  box-shadow:0 0 0 1px rgba(0,255,170,0.5) inset, 0 0 20px rgba(0,255,170,0.5) !important;',
      '  transform:translateY(-1px);',
      '}',
      'button.principal:disabled, .principal:disabled {',
      '  opacity:.4 !important;',
      '  background:linear-gradient(135deg,#1a2a2a 0%,#152020 100%) !important;',
      '  color:#4a7a7a !important;',
      '  border-color:#2a4040 !important;',
      '  box-shadow:none !important;',
      '  cursor:not-allowed;',
      '}',
      /* botón secundario */
      'button:not(.principal):not(.primary):not(.cc-ignorar-tema), button.secundario {',
      '  background:transparent;',
      '  color:var(--cc-texto);',
      '  border:1px solid var(--cc-linea);',
      '  border-radius:5px;',
      '  font-family:var(--cc-mono);',
      '  letter-spacing:1px;',
      '  text-transform:uppercase;',
      '  font-weight:700;',
      '  transition:all .15s ease;',
      '}',
      'button:not(.principal):not(.primary):not(.cc-ignorar-tema):hover, button.secundario:hover {',
      '  border-color:var(--cc-neon);',
      '  color:var(--cc-neon);',
      '  box-shadow:0 0 12px rgba(0,255,170,0.2);',
      '}',
      /* progress bar (ya hay otro bloque arriba, lo complementamos) */
      '#progreso progress::-webkit-progress-bar { background:#02050a !important; border:1px solid var(--cc-linea); }',
      /* enlaces */
      'a { color:var(--cc-neon); }',
      'a:hover { color:var(--cc-cyan); text-shadow:0 0 8px rgba(0,170,255,0.4); }',
      /* código */
      'code, pre, kbd {',
      '  background:#02050a;',
      '  color:var(--cc-neon);',
      '  border:1px solid rgba(0,255,170,0.2);',
      '  border-radius:3px;',
      '  padding:2px 6px;',
      '  font-family:var(--cc-mono);',
      '}',
      /* la caja de reutilizar que ya existe */
      '#cc-reutilizar-caja { color:var(--cc-texto); }',
      /* scrollbar oscura */
      '::-webkit-scrollbar { width:10px; height:10px; }',
      '::-webkit-scrollbar-track { background:#02050a; }',
      '::-webkit-scrollbar-thumb { background:var(--cc-linea); border-radius:5px; }',
      '::-webkit-scrollbar-thumb:hover { background:var(--cc-neon); }'
    ].join('\n');
    document.head.appendChild(s);
  }

  function vigilarFinal() {
    var informe = document.getElementById('informe');
    var titulo = document.getElementById('informe-titulo');
    var progreso = document.getElementById('progreso');
    var barra = document.getElementById('barra');
    if (!informe || !titulo || !progreso) return;

    function esFinOk() {
      /* Terminado bien = #informe visible y el título NO dice "No he podido terminar".
         "Parado" también cuenta como terminado (lo que haya quedado se guardó). */
      if (informe.hidden) return false;
      var t = (titulo.textContent || '').toLowerCase();
      return t.indexOf('no he podido') < 0;
    }
    function aplicar() {
      if (esFinOk()) {
        /* texto TERMINADO (sustituye "Listo" / "Parado") */
        if (!titulo.classList.contains('cc-ok')) {
          var dice = (titulo.textContent || '').trim();
          if (/^listo$/i.test(dice) || /^parado/i.test(dice)) {
            titulo.textContent = 'TERMINADO';
          }
          titulo.classList.add('cc-ok');
        }
        /* barra en verde al 100% */
        progreso.classList.add('cc-terminado');
        if (barra && !barra.hasAttribute('value')) barra.value = 100;
        try { if (barra && (+barra.value || 0) < 100) barra.value = 100; } catch (e) {}
      } else {
        progreso.classList.remove('cc-terminado');
        titulo.classList.remove('cc-ok');
      }
    }
    var obs = new MutationObserver(aplicar);
    obs.observe(informe, { attributes: true, attributeFilter: ['hidden'] });
    obs.observe(titulo, { childList: true, characterData: true, subtree: true });
    aplicar();
  }

  /* ------------- v4.9: checkbox "Proceder automático" ------------------
     Diego pidió un check al lado del botón "Crear los clips". Si está
     activo, cuando el ClipCut (padre) termine recortador + descargador,
     dispara click automáticamente sobre el botón sin que Diego tenga
     que estar aquí. La comunicación padre-iframe se hace por
     window.postMessage. */
  function inyectarCheckAutoProceder() {
    var btn = document.getElementById('btn-empezar');
    if (!btn || document.getElementById('cc-auto-proceder')) return;

    /* Estilo gamer-dark coherente con ClipCut */
    var css = document.createElement('style');
    css.textContent = ''
      + '#cc-auto-caja{display:inline-flex;align-items:center;gap:8px;margin-left:12px;padding:8px 12px;'
      + 'background:#06080c;border:1px solid #00ffaa44;border-radius:6px;'
      + 'font-family:Consolas,Monaco,monospace;font-size:12px;color:#00ffaa;'
      + 'letter-spacing:1px;text-transform:uppercase;cursor:pointer;vertical-align:middle;transition:all .15s ease;}'
      + '#cc-auto-caja:hover{border-color:#00ffaa;box-shadow:0 0 10px rgba(0,255,170,0.25);}'
      + '#cc-auto-caja input{accent-color:#00ffaa;width:16px;height:16px;cursor:pointer;}'
      + '#cc-auto-caja.activo{border-color:#00ffaa;background:#001a14;box-shadow:0 0 12px rgba(0,255,170,0.3);}'
      + '#cc-auto-estado{display:block;color:#6a8080;font-size:10px;letter-spacing:1px;margin-top:4px;'
      + 'font-family:Consolas,Monaco,monospace;text-transform:none;}'
      + '#cc-auto-estado.esperando{color:#ff9955;}'
      + '#cc-auto-estado.listo{color:#00ff88;}';
    document.head.appendChild(css);

    var caja = document.createElement('label');
    caja.id = 'cc-auto-caja';
    caja.setAttribute('title', 'Si lo activas y se cumplen el recortador y la descarga de imágenes, el proceso arranca solo sin que tengas que pulsar nada.');

    var chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.id = 'cc-auto-proceder';

    var txt = document.createElement('span');
    txt.innerHTML = '&#9889; Proceder automático<br><small id="cc-auto-estado">se activa cuando terminen los pasos 1 y 2</small>';

    caja.appendChild(chk);
    caja.appendChild(txt);

    /* Insertar justo después del botón "Crear los clips" */
    if (btn.parentNode) {
      if (btn.nextSibling) btn.parentNode.insertBefore(caja, btn.nextSibling);
      else btn.parentNode.appendChild(caja);
    }

    function avisarAPadre() {
      try { window.parent.postMessage({ cc: 'autoProcederCambiado', valor: chk.checked }, '*'); } catch (e) {}
    }
    chk.addEventListener('change', function () {
      caja.classList.toggle('activo', chk.checked);
      var est = document.getElementById('cc-auto-estado');
      if (est) {
        if (chk.checked) {
          est.textContent = 'armado — arrancará solo al terminar los pasos 1 y 2';
          est.className = 'esperando';
        } else {
          est.textContent = 'se activa cuando terminen los pasos 1 y 2';
          est.className = '';
        }
      }
      avisarAPadre();
    });
  }

  /* v10.17: el padre nos puede pedir que RE-ESCANEEMOS la carpeta de material.
     Útil cuando el usuario abrió el editor antes de que el recortador o el
     descargador terminaran de escribir sus archivos. Se dispara automáticamente
     cuando el hook detecta que el recortador terminó. */
  window.addEventListener('message', function (ev) {
    if (!ev.data || ev.data.cc !== 'recargarMaterial') return;
    var info = window.CC_INFO || {};
    var ruta = (ev.data.ruta || info.materialRuta || '').trim();
    if (!ruta) {
      try { window.parent.postMessage({ cc: 'recargarMaterialResultado', ok: false, motivo: 'sin ruta' }, '*'); } catch (e) {}
      return;
    }
    (async function () {
      try {
        estado('Recargando material de «' + nombreDeRuta(ruta) + '»...');
        /* v10.20: recarga por el camino NATIVO. Primero listamos la carpeta
           sólo para informar MB/cantidades; la carga real la hace el editor
           vía btn-entrada -> recorrerHandle. */
        var nVid = 0, nImg = 0, bytesVid = 0;
        try {
          var items = await API.editorListarCarpeta(ruta);
          for (var i = 0; i < items.length; i++) {
            var n = items[i].nombre || '';
            if (VIDEO_RX.test(n)) { nVid++; bytesVid += (items[i].bytes || 0); }
            else if (IMAGEN_RX.test(n)) nImg++;
          }
        } catch (e) {}
        /* dispara la carga nativa */
        _rutasPicker['clips-entrada'] = ruta;
        cargarMaterialNativo();
        var mbVid = Math.round(bytesVid / 1048576);
        estado('Material recargado: ' + nVid + ' video(s) (' + mbVid + ' MB), ' + nImg + ' imagen(es)');
        try { window.parent.postMessage({ cc: 'recargarMaterialResultado', ok: true, videos: nVid, imagenes: nImg, mbVideo: mbVid }, '*'); } catch (e) {}
      } catch (e) {
        estado('No he podido recargar la carpeta: ' + (e.message || e));
        try { window.parent.postMessage({ cc: 'recargarMaterialResultado', ok: false, motivo: (e && e.message) || String(e) }, '*'); } catch (_e) {}
      }
    })();
  });

  /* ------------- v10.23: AUTO = "manual pero automatizado" --------------
     La lógica de Diego (la correcta): cuando terminan los 2 pasos de
     ClipCut, el editor debe hacer EXACTAMENTE lo que Diego hace a mano y
     que SÍ funciona:
        1) LLENAR LA DIRECCIÓN SOLITO: cargar la carpeta del material por el
           camino nativo (btn-entrada -> showDirectoryPicker nuestro ->
           recorrerHandle -> medirVideos). Idéntico a pulsar "Elegir la
           carpeta" a mano.
        2) ESPERAR a que esa carga TERMINE de verdad. El editor, al acabar,
           llama a comprueba() que RE-HABILITA el botón "Crear los clips"
           sólo cuando hay material cargado (vídeo y/o imágenes) y la salida
           fijada. Ese es nuestro semáforo fiable.
        3) CLICK SOLITO en "Crear los clips".
     Antes el auto sólo hacía el paso 3 (click), y encima podía dispararse
     ANTES de que el vídeo se recargara -> 0 trozos de vídeo. Ahora hacemos
     la secuencia completa y en orden. */
  function esperarBoton(btn, tope) {
    return new Promise(function (resolve) {
      if (!btn) return resolve(false);
      var t0 = Date.now();
      var iv = setInterval(function () {
        if (!btn.disabled) { clearInterval(iv); resolve(true); }
        else if (Date.now() - t0 > tope) { clearInterval(iv); resolve(false); }
      }, 250);
    });
  }

  async function procederAutomatico(ruta) {
    if (window.__ccAutoEnMarcha) return;
    window.__ccAutoEnMarcha = true;
    var btn = document.getElementById('btn-empezar');
    var btnEntrada = document.getElementById('btn-entrada');
    var est = document.getElementById('cc-auto-estado');
    try {
      /* 1) LLENAR LA DIRECCIÓN: cargamos la carpeta fresca por el camino nativo */
      if (ruta) _rutasPicker['clips-entrada'] = ruta;
      /* v10.24: si el editor YA tiene cargada ESTA carpeta con su vídeo (p.ej.
         una recarga manual previa ya la leyó entera), NO la volvemos a leer:
         leer de nuevo el vídeo de cientos de MB es justo lo que hace lento.
         Saltamos directo al click. Sólo saltamos cuando hay vídeo cargado;
         para carpetas de sólo-fotos recargar es barato. */
      var E0 = window.EditorDebug || {};
      var mismaCarpeta = ruta && E0.nombreEntrada === nombreDeRuta(ruta);
      var yaCargadoConVideo = mismaCarpeta && btn && !btn.disabled && E0.videos && E0.videos.length > 0;
      if (btnEntrada && _rutasPicker['clips-entrada'] && !yaCargadoConVideo) {
        if (btn) btn.disabled = true;      /* se re-habilita SOLO cuando el material termine de cargar */
        estado('Automático: cargando la carpeta del material…');
        if (est) { est.textContent = 'cargando el material…'; est.className = 'esperando'; }
        _ultimoClickNativo = 0;            /* saltamos el candado anti-doble-click para forzar la carga fresca */
        cargarMaterialNativo();
        /* 2) ESPERAR a que la carga termine (comprueba() re-habilita el botón) */
        var listo = await esperarBoton(btn, 120000);
        if (!listo) {
          estado('Automático: el material no cargó a tiempo. Pulsa «Crear los clips» a mano.');
          if (est) { est.textContent = 'el material no cargó — pulsa Crear los clips a mano'; est.className = 'esperando'; }
          window.__ccAutoEnMarcha = false;
          return;
        }
      }
      /* 3) CLICK EN CREAR LOS CLIPS */
      if (btn && !btn.disabled) {
        estado('Automático: creando los clips…');
        if (est) { est.textContent = 'creando los clips…'; est.className = 'listo'; }
        btn.click();
        try { window.parent.postMessage({ cc: 'editorArrancado' }, '*'); } catch (e) {}
      } else {
        estado('Automático: no pude crear los clips (el botón no quedó disponible).');
        if (est) { est.textContent = 'auto fallido — pulsa Crear los clips a mano'; est.className = 'esperando'; }
        window.__ccAutoEnMarcha = false;
      }
    } catch (e) {
      estado('Automático falló: ' + (e && e.message || e));
      window.__ccAutoEnMarcha = false;
    }
  }

  window.addEventListener('message', function (ev) {
    if (!ev.data || ev.data.cc !== 'autoProceder') return;
    var chk = document.getElementById('cc-auto-proceder');
    if (!chk || !chk.checked) return;
    var ruta = (ev.data.ruta || (window.CC_INFO && window.CC_INFO.materialRuta) || '').trim();
    procederAutomatico(ruta);
  });

  /* ------------- v10.19: espejo del progreso hacia ClipCut --------------
     Diego no veía la barra amarilla dentro del iframe. Dos medidas:
       a) cuando el editor está trabajando (#btn-cancelar visible o
          #progreso destapado) forzamos #progreso visible y lo traemos
          a la vista una vez;
       b) cada 500 ms mandamos al padre {pct, estado, subestado, activo}
          para que ClipCut pinte SU PROPIA barra amarilla fuera del iframe.
     Polling (no MutationObserver) porque <progress>.value cambia por
     propiedad, no por atributo. */
  function vigilarProgreso() {
    var progreso = document.getElementById('progreso');
    var barra = document.getElementById('barra');
    var est = document.getElementById('estado');
    var sub = document.getElementById('subestado');
    var cancelar = document.getElementById('btn-cancelar');
    var informe = document.getElementById('informe');
    if (!progreso) return;
    var yaDesplazado = false;
    var ultimoActivo = null;
    setInterval(function () {
      var trabajando = (cancelar && !cancelar.hidden) || !progreso.hidden;
      var terminado = !!(informe && !informe.hidden);
      if (trabajando && !terminado) {
        if (progreso.hidden) progreso.hidden = false;
        if (progreso.style.display === 'none') progreso.style.display = '';
        if (!yaDesplazado) {
          yaDesplazado = true;
          try { progreso.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {}
        }
      } else {
        yaDesplazado = false;
      }
      var pct = 0;
      try { pct = barra ? Math.max(0, Math.min(100, Number(barra.value) || 0)) : 0; } catch (e) {}
      var msg = {
        cc: 'progresoEditor',
        activo: !!(trabajando && !terminado),
        terminado: terminado,
        pct: Math.round(pct),
        estado: est ? (est.textContent || '').trim() : '',
        sub: sub ? (sub.textContent || '').trim() : ''
      };
      /* mandamos siempre que haya actividad o cambie de estado */
      if (msg.activo || msg.terminado || ultimoActivo !== msg.activo) {
        try { window.parent.postMessage(msg, '*'); } catch (e) {}
      }
      ultimoActivo = msg.activo;
    }, 500);
  }

  /* ------------- Lanzamos cuando el DOM esté listo -------------------- */
  function arrancarPuente() {
    inyectarTemaGamer();           // v10.13: tema global gamer-dark
    inyectarEstilosProgreso();
    arrancarSegunModo();
    vigilarFinal();
    inyectarCheckAutoProceder();
    vigilarProgreso();             // v10.19: barra amarilla espejada al padre
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      /* Esperamos un tick para que el arranca() del editor haya corrido también. */
      setTimeout(arrancarPuente, 0);
    });
  } else {
    setTimeout(arrancarPuente, 0);
  }
})();
