/* paso-final-hook.js — v4.8
 * Observa el estado del recortador y del descargador de imágenes de v4.7
 * SIN tocar su código. Cuando los dos terminan, habilita el botón
 * "PASO FINAL". El botón "Reutilizar…" siempre queda disponible.
 *
 * Convenciones del DOM de v4.7 (confirmadas leyendo app.js):
 *   · Recortador: muestra #zona-resultado con #res-titulo = 'Listo' al terminar.
 *   · Descargador de imágenes: muestra el botón #btn-img-abrir (no-hidden) al terminar.
 */
(function () {
  'use strict';

  var btnPaso = document.getElementById('btn-paso-final');
  var estado = document.getElementById('paso-final-estado');
  if (!btnPaso) return;

  var recortadorListo = false;
  var descargadorListo = false;
  /* v10.12: autoProceder lo marca el usuario DENTRO del editor (checkbox
     inyectado por puente-electron.js al lado del botón "Crear los clips").
     Se guarda aquí a nivel ClipCut para que el hook pueda decidir cuándo
     disparar automáticamente. */
  window.CC_autoProceder = false;
  window.CC_editorYaArrancado = false;

  function nombreArtista() {
    var i = document.getElementById('nombre');
    return i ? (i.value || '').trim() : '';
  }

  function slugMaterial(nombre) {
    /* Copia fiel de _slugArtistaMaterial() del app.js v4.7 para que apuntemos
       EXACTAMENTE a la misma carpeta que creó el descargador y donde guardó
       el recortador el vídeo final. */
    var base = (nombre || '').toUpperCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[\\/:*?"<>|]+/g, ' ')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '');
    return (base || 'ARTISTA') + '_material';
  }
  /* v12.7: nombre de la carpeta puesto por Diego en el recortador (casilla
     "Nombre de la carpeta"). Si está llena MANDA (ahí guardó el recortador y el
     descargador); si está vacía, NOMBRE_material como antes. Así el editor
     busca el material EN LA MISMA carpeta. */
  function carpetaMaterialActual() {
    var elCarp = document.getElementById('carpeta-nombre');
    var puesta = (elCarp && elCarp.value || '').replace(/[\\/:*?"<>|]+/g, ' ')
      .replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').trim();
    if (puesta) return puesta;
    var nom = nombreArtista();
    return nom ? slugMaterial(nom) : '';
  }
  function rutaMaterialSugerida() {
    return new Promise(function (res) {
      if (!window.ClipCut || !window.ClipCut.editorRutaDescargas) return res('');
      window.ClipCut.editorRutaDescargas().then(function (desc) {
        if (!desc) return res('');
        var carpeta = carpetaMaterialActual();
        if (!carpeta) return res('');
        var sep = (desc.indexOf('\\') >= 0 && desc.indexOf('/') < 0) ? '\\' : '/';
        res(desc + (desc.slice(-1) === sep ? '' : sep) + carpeta);
      }).catch(function () { res(''); });
    });
  }

  function refrescar() {
    /* v10.12: el botón PASO FINAL YA no está deshabilitado nunca.
       Diego puede abrir el editor desde el principio e ir configurándolo
       en paralelo mientras el recortador y el descargador terminan.
       El estado solo informa en texto. */
    btnPaso.disabled = false;
    var hayNombre = !!nombreArtista();
    var pendientes = [];
    if (!hayNombre) pendientes.push('nombre del personaje');
    if (!recortadorListo) pendientes.push('recortador');
    if (!descargadorListo) pendientes.push('imágenes');
    if (!pendientes.length) {
      if (estado) estado.textContent = window.CC_autoProceder
        ? 'Listo — procediendo automáticamente...'
        : 'Listo — pulsa Crear los clips abajo';
    } else {
      if (estado) estado.textContent = 'Esperando: ' + pendientes.join(', ') + '  (puedes ir configurando el editor abajo)';
    }
    /* v10.12: si ambos pasos están listos Y el usuario marcó auto-proceder
       en el editor, lanzamos el proceso automáticamente una sola vez. */
    tratarAutoProceder();
  }

  async function tratarAutoProceder() {
    if (window.CC_editorYaArrancado) return;
    if (!window.CC_autoProceder) return;
    if (!recortadorListo || !descargadorListo) return;
    if (!nombreArtista()) return;
    var iframe = document.getElementById('cc-editor-iframe');
    if (!iframe || !iframe.contentWindow) return;
    /* v10.23: marcamos YA para que no se dispare dos veces mientras calculamos
       la ruta (rutaMaterialSugerida es async). */
    window.CC_editorYaArrancado = true;
    /* v10.23: mandamos la RUTA FRESCA del material. El editor (puente) hará
       la secuencia completa: cargar la carpeta -> esperar a que termine ->
       pulsar "Crear los clips". Así es "manual pero automatizado" y en orden. */
    var ruta = '';
    try { ruta = (await rutaMaterialSugerida()) || ''; } catch (e) {}
    try {
      iframe.contentWindow.postMessage({ cc: 'autoProceder', ruta: ruta }, '*');
    } catch (e) { window.CC_editorYaArrancado = false; }
  }

  /* v10.17: cuando el recortador O el descargador terminan, si el editor
     está abierto, pedirle que RE-ESCANEE la carpeta de material. Así si el
     usuario abrió el editor antes de que el video o las imágenes se
     escribieran a disco, verá los archivos frescos sin tener que
     cerrarlo y reabrirlo. */
  async function pedirRecarga() {
    var cajaE = document.getElementById('cc-editor-inline-caja');
    var iframe = document.getElementById('cc-editor-iframe');
    if (!cajaE || cajaE.hidden || !iframe || !iframe.contentWindow) return;
    var nombre = nombreArtista();
    if (!nombre) return;
    var ruta = '';
    try { ruta = (await rutaMaterialSugerida()) || ''; } catch (e) {}
    if (!ruta) return;
    try {
      iframe.contentWindow.postMessage({ cc: 'recargarMaterial', ruta: ruta }, '*');
    } catch (e) {}
  }

  /* v10.12: el editor nos avisa cuando el usuario alterna el checkbox */
  window.addEventListener('message', function (ev) {
    if (!ev.data || !ev.data.cc) return;
    if (ev.data.cc === 'autoProcederCambiado') {
      window.CC_autoProceder = !!ev.data.valor;
      refrescar();
    } else if (ev.data.cc === 'editorArrancado') {
      window.CC_editorYaArrancado = true;
    }
  });

  /* ------------- vigilantes ------------------------------------------ */
  function vigilarRecortador() {
    var zona = document.getElementById('zona-resultado');
    var tit = document.getElementById('res-titulo');
    if (!zona || !tit) return;
    var obs = new MutationObserver(function () {
      /* "Listo" | "Parado (guardado lo hecho)" cuentan como terminado;
         "No he podido terminar" NO. */
      var visible = !zona.hidden && zona.getAttribute('hidden') == null;
      var t = (tit.textContent || '').toLowerCase();
      if (visible && (t.indexOf('listo') === 0 || t.indexOf('parado') === 0)) {
        if (!recortadorListo) {
          recortadorListo = true;
          refrescar();
          /* v10.17: avisa al editor para que re-escanee la carpeta y vea el video nuevo.
             v10.23: si el auto-proceder está ON, NO recargamos aquí: la carga
             autoritativa la hace procederAutomatico() en el editor, y una
             recarga suelta aquí podría pisarla. */
          setTimeout(function () { if (!window.CC_autoProceder) pedirRecarga(); }, 500);
        }
      }
    });
    obs.observe(zona, { attributes: true, childList: true, subtree: true });
    /* por si ya está listo al cargar la página (resumen de sesión previa, raro
       pero inofensivo) */
    try {
      if (!zona.hidden) {
        var t = (tit.textContent || '').toLowerCase();
        if (t.indexOf('listo') === 0 || t.indexOf('parado') === 0) recortadorListo = true;
      }
    } catch (e) {}
  }
  function vigilarDescargador() {
    var btn = document.getElementById('btn-img-abrir');
    if (!btn) return;
    var obs = new MutationObserver(function () {
      if (!btn.hidden && btn.getAttribute('hidden') == null) {
        if (!descargadorListo) {
          descargadorListo = true;
          refrescar();
          /* v10.17: avisa al editor para que re-escanee la carpeta y vea las imágenes nuevas.
             v10.23: con auto-proceder ON la carga la hace procederAutomatico(). */
          setTimeout(function () { if (!window.CC_autoProceder) pedirRecarga(); }, 500);
        }
      }
    });
    obs.observe(btn, { attributes: true, attributeFilter: ['hidden'] });
    if (!btn.hidden) descargadorListo = true;
  }
  function vigilarRefrescar() {
    /* Si el usuario pulsa Refrescar o cambia el nombre, reseteamos.
       Igual que v4.7 cuando empieza de cero. */
    var r = document.getElementById('btn-refrescar');
    if (r) r.addEventListener('click', function () {
      recortadorListo = false; descargadorListo = false;
      /* v10.13: Diego pidió que Refrescar también limpie los campos de
         texto que v4.7 conserva (nombre del personaje, URL pegada,
         carpeta de salida) para empezar realmente desde cero. */
      ['nombre', 'url-input', 'carpeta-salida', 'carpeta-nombre'].forEach(function (id) {
        var el = document.getElementById(id);
        if (el && 'value' in el) {
          el.value = '';
          try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
          try { el.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) {}
        }
      });
      /* También plegamos el editor si estaba abierto, para que no apunte
         a datos viejos al abrirlo con otro personaje. */
      try { ocultarEditorInline(); } catch (e) {}
      refrescar();
    });
    var n = document.getElementById('nombre');
    if (n) n.addEventListener('input', refrescar);
  }

  /* ------------- v10.12: EDITOR INLINE SCROLLEABLE ---------------------
     Antes era un overlay fullscreen con botón "Volver". Ahora el iframe
     vive en una tarjeta que aparece ABAJO del flujo principal, sin ocupar
     toda la pantalla. Diego puede seguir viendo lo que pasa arriba
     (recortador, descargador) mientras configura el editor abajo, y
     cuando los tres estén listos activa el auto-proceder desde dentro
     del propio editor. */
  var cajaEditor = document.getElementById('cc-editor-inline-caja');
  var iframeEditor = document.getElementById('cc-editor-iframe');
  var tituloEditor = document.getElementById('cc-editor-titulo');
  var infoEditor = document.getElementById('cc-editor-info');
  var btnCerrar = document.getElementById('cc-editor-cerrar');

  /* v10.37: el iframe crece hasta el alto total de su contenido (se ve entero,
     sin caja con scroll propio). RENDIMIENTO: NADA de ResizeObserver ni de un
     intervalo rápido — en la v10.36 eso disparaba reflows en bucle mientras el
     editor montaba los clips y le robaba tiempo al codificador (el montaje se
     puso lentísimo). Ahora medimos solo en momentos puntuales (al abrir, al
     terminar, al cambiar el tamaño de ventana) y CONGELAMOS el alto mientras
     procesa, que es cuando el DOM del editor cambia a cada rato. */
  var _procesandoEditor = false;
  var _reajusteT = null;
  function ajustarAltoEditor() {
    try {
      if (!iframeEditor || cajaEditor.hidden) return;
      var d = iframeEditor.contentDocument;
      if (!d) return;
      var h = Math.max(
        d.documentElement ? d.documentElement.scrollHeight : 0,
        d.body ? d.body.scrollHeight : 0
      );
      var actual = parseInt(iframeEditor.style.height, 10);
      if (isNaN(actual)) actual = 0;
      if (h > 0 && Math.abs(h - actual) > 2) {
        iframeEditor.style.height = h + 'px';
      }
    } catch (e) {}
  }
  /* mide unas pocas veces tras un cambio (para captar contenido que llega
     async) y PARA. Nada continuo, nada de observadores. */
  function pedirReajuste(veces) {
    if (_reajusteT) { clearTimeout(_reajusteT); _reajusteT = null; }
    var quedan = veces || 1;
    (function paso() {
      ajustarAltoEditor();
      if (--quedan > 0) _reajusteT = setTimeout(paso, 300);
    })();
  }
  function iniciarSyncAlto() {
    detenerSyncAlto();
    /* al abrir: ajusta varias veces en los primeros ~2.4 s y para */
    pedirReajuste(8);
  }
  function detenerSyncAlto() {
    if (_reajusteT) { clearTimeout(_reajusteT); _reajusteT = null; }
  }
  window.addEventListener('resize', function () {
    if (!_procesandoEditor) pedirReajuste(2);
  });

  function construirURLEditor(opts) {
    var p = new URLSearchParams();
    p.set('artista', opts.artista || '');
    p.set('modo', opts.modo || 'paso-final');
    p.set('material', opts.materialRuta || '');
    p.set('salida', opts.salidaRuta || '');
    p.set('maxFotos', String(opts.maxFotos || 0));
    /* v10.30: cache-buster. Electron cacheaba el iframe del editor y, como se
       prueba el mismo material (misma URL), podía quedarse con una versión
       vieja de editor.html -> los parches del editor no se cargaban. Un
       parámetro único por apertura fuerza carga fresca siempre. */
    p.set('cb', String(Date.now()));
    return 'editor/editor.html?' + p.toString();
  }

  function mostrarEditorInline(opts) {
    if (!cajaEditor || !iframeEditor) return;
    if (tituloEditor) tituloEditor.textContent = '// EDITOR DE CLIPS — PASO FINAL';
    if (infoEditor) {
      var partes = [];
      if (opts.artista) partes.push('<b>' + opts.artista.toUpperCase() + '</b>');
      partes.push('configúralo mientras el resto termina');
      infoEditor.innerHTML = partes.join(' &nbsp;·&nbsp; ');
    }
    /* v10.36: al cargar el editor lo estiramos a su alto real -> se ve entero,
       SIN caja con scroll propio. El editor se usa con el scroll normal de la
       página. */
    iframeEditor.style.height = '600px';
    iframeEditor.onload = iniciarSyncAlto;
    iframeEditor.src = construirURLEditor(opts);
    cajaEditor.hidden = false;
    try { var pb0 = document.getElementById('cc-progreso-editor'); if (pb0) pb0.hidden = true; } catch (e) {}
    /* reseteamos el flag por si el usuario cierra y reabre */
    window.CC_editorYaArrancado = false;
    /* v10.36: el desliz al abrir SÍ se mantiene (lo pidió Diego): la página
       baja suave hasta el PASO FINAL. Lo que se quitó fue la caja con scroll
       interno, no este desplazamiento. */
    setTimeout(function () {
      try { cajaEditor.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) {}
    }, 80);
  }

  function ocultarEditorInline() {
    if (!cajaEditor || !iframeEditor) return;
    detenerSyncAlto();
    _procesandoEditor = false;
    cajaEditor.hidden = true;
    try { var pb = document.getElementById('cc-progreso-editor'); if (pb) pb.hidden = true; } catch (e) {}
    try { iframeEditor.onload = null; iframeEditor.src = 'about:blank'; } catch (e) {}
    try { iframeEditor.style.height = '600px'; } catch (e) {}
    window.CC_editorYaArrancado = false;
    window.CC_autoProceder = false;
  }

  if (btnCerrar) btnCerrar.addEventListener('click', ocultarEditorInline);
  /* v10.17: botón manual de recarga del material */
  var btnRecargar = document.getElementById('cc-editor-recargar');
  if (btnRecargar) btnRecargar.addEventListener('click', function () {
    pedirRecarga();
    if (estado) estado.textContent = 'Pidiendo al editor que vuelva a leer la carpeta...';
  });

  /* v10.19: barra amarilla ESPEJADA del editor, pintada en ClipCut (fuera
     del iframe). El puente manda {cc:'progresoEditor', activo, terminado,
     pct, estado, sub} cada 500 ms mientras trabaja. */
  var pBox = document.getElementById('cc-progreso-editor');
  var pTxt = document.getElementById('cc-progreso-editor-txt');
  var pPct = document.getElementById('cc-progreso-editor-pct');
  var pBar = document.getElementById('cc-progreso-editor-barra');
  var pSub = document.getElementById('cc-progreso-editor-sub');
  window.addEventListener('message', function (ev) {
    if (!ev.data || ev.data.cc !== 'progresoEditor' || !pBox) return;
    var d = ev.data;
    if (d.activo) {
      /* v10.37: al ENTRAR en proceso, congelamos el ajuste de alto (el DOM del
         editor cambia a cada rato y re-medir ahí ralentiza el montaje). Lo
         ajustamos una sola vez ahora, para que el recuadro "TRABAJANDO" quepa,
         y no lo volvemos a tocar hasta que termine. */
      if (!_procesandoEditor) {
        _procesandoEditor = true;
        pedirReajuste(2);
      }
      pBox.hidden = false;
      if (pTxt) { pTxt.textContent = d.estado || 'MONTANDO CLIPS…'; pTxt.style.color = '#e8c74a'; }
      if (pPct) { pPct.textContent = (d.pct || 0) + '%'; pPct.style.color = '#e8c74a'; }
      if (pBar) { pBar.style.width = (d.pct || 0) + '%'; pBar.style.background = '#e8c74a'; pBar.style.boxShadow = '0 0 12px rgba(232,199,74,0.6)'; }
      if (pSub) pSub.textContent = d.sub || '';
    } else if (d.terminado) {
      /* v10.37: terminó -> reanudamos y reajustamos para que quepa todo */
      _procesandoEditor = false;
      pedirReajuste(5);
      pBox.hidden = false;
      if (pTxt) { pTxt.textContent = '✔ TERMINADO'; pTxt.style.color = '#00ff88'; }
      if (pPct) { pPct.textContent = '100%'; pPct.style.color = '#00ff88'; }
      if (pBar) { pBar.style.width = '100%'; pBar.style.background = '#00ff88'; pBar.style.boxShadow = '0 0 12px rgba(0,255,136,0.6)'; }
      if (pSub) { var _cm = carpetaMaterialActual(); pSub.textContent = 'Clips listos en Descargas\\' + (_cm ? _cm.replace(/_material$/, '_FINAL') : '(NOMBRE)_FINAL'); }
    }
  });

  /* Escuchamos la respuesta del iframe para actualizar el estado */
  window.addEventListener('message', function (ev) {
    if (!ev.data || ev.data.cc !== 'recargarMaterialResultado') return;
    if (!estado) return;
    if (ev.data.ok) {
      estado.textContent = 'Material recargado: ' + (ev.data.videos || 0) + ' video(s)' + (ev.data.mbVideo != null ? ' (' + ev.data.mbVideo + ' MB)' : '') + ', ' + (ev.data.imagenes || 0) + ' imagen(es)';
    } else {
      estado.textContent = 'No se pudo recargar: ' + (ev.data.motivo || '');
    }
  });

  /* ------------- acción del botón PASO FINAL --------------------------
     v10.14: ya NO se bloquea si falta el nombre. Diego quiere poder abrir
     el editor en cualquier momento. Si no hay nombre, el editor se abre
     igual con material vacío y el usuario puede elegir carpeta manualmente
     dentro del editor. El estado informa qué falta pero no para la acción. */
  async function abrirPasoFinal(e) {
    try {
      if (e && e.preventDefault) e.preventDefault();
      var nombre = nombreArtista();
      var material = '';
      if (nombre) {
        try { material = (await rutaMaterialSugerida()) || ''; } catch (err) {}
      }
      mostrarEditorInline({
        artista: nombre,
        modo: 'paso-final',
        materialRuta: material,
        salidaRuta: ''
      });
      if (estado) {
        estado.textContent = nombre
          ? 'Editor abierto abajo — configúralo mientras el resto termina'
          : 'Editor abierto. Si vas a usarlo con material de ClipCut, pon arriba el nombre del personaje.';
      }
    } catch (err) {
      if (estado) estado.textContent = 'Fallo al abrir el editor: ' + (err && err.message || err);
      try { console.error('[paso-final] abrirPasoFinal:', err); } catch (_e) {}
    }
  }

  btnPaso.addEventListener('click', abrirPasoFinal);
  /* v10.14: diagnóstico útil en consola para que si pasa algo raro Diego
     pueda abrir DevTools (Ctrl+Shift+I) y vea exactamente qué pasó. */
  try { console.log('[paso-final] hook listo. btn=' + !!btnPaso + ' caja=' + !!cajaEditor + ' iframe=' + !!iframeEditor + ' ClipCut=' + !!window.ClipCut); } catch (_e) {}

  vigilarRecortador();
  vigilarDescargador();
  vigilarRefrescar();
  refrescar();

  /* ------------- v5.1: botón "Borrar caché" ---------------------------- */
  var btnCache = document.getElementById('btn-borrar-cache');
  var lblCache = document.getElementById('cc-cache-tam');
  function fmtMB(bytes) {
    if (!bytes || bytes < 0) return '';
    var mb = bytes / 1048576;
    if (mb < 1) return '(' + (bytes / 1024).toFixed(0) + ' KB)';
    if (mb < 1024) return '(' + mb.toFixed(0) + ' MB)';
    return '(' + (mb / 1024).toFixed(1) + ' GB)';
  }
  async function refrescarTamCache() {
    if (!lblCache || !window.ClipCut || !window.ClipCut.tamCacheTotal) return;
    try {
      var r = await window.ClipCut.tamCacheTotal();
      lblCache.textContent = r && r.bytes > 0 ? fmtMB(r.bytes) : '';
    } catch (e) {}
  }
  if (btnCache) {
    btnCache.addEventListener('click', async function () {
      btnCache.disabled = true;
      try {
        var r = await window.ClipCut.borrarCacheTotal();
        if (r && r.ok) {
          if (lblCache) lblCache.textContent = '';
          /* mensaje breve en el estado del paso final */
          if (estado) estado.textContent = 'Caché borrada: ' + fmtMB(r.bytes) + ' en ' + r.borrados + ' archivo(s)';
          setTimeout(function () { if (estado && estado.textContent.indexOf('Caché borrada') === 0) estado.textContent = ''; refrescar(); }, 4000);
        }
      } catch (e) {
        if (estado) estado.textContent = 'No se pudo borrar: ' + (e.message || e);
      } finally {
        btnCache.disabled = false;
        refrescarTamCache();
      }
    });
    refrescarTamCache();
    /* refrescamos cuando se vacían las descargas por el botón viejo (btn-vaciar-url)
       o cuando terminan descargas nuevas (su carpeta crece) */
    setInterval(refrescarTamCache, 30000);
  }
})();
