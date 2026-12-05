/* preload: expone al renderer solo los puentes necesarios */
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

/* v9.0: estado de streams del recortador. Vive aquí porque contextBridge
   expone proxies inmutables al renderer y no puede gestionarlo él mismo.
   El renderer solo nos pasa un markerId (contador local suyo); nosotros
   mapeamos markerId → sid (id del archivo temporal en main). */
const _streamsRec = new Map();

const _MAGIC = [0xC7, 0x1A, 0xCC, 0x75, 0x74, 0x53, 0x54, 0x52];
function _esMarkerStream(b) {
  if (!b || b.length !== 12) return false;
  for (let i = 0; i < 8; i++) if (b[i] !== _MAGIC[i]) return false;
  return true;
}
function _leerIdDelMarker(b) {
  return ((b[8] << 24) >>> 0) + (b[9] << 16) + (b[10] << 8) + b[11];
}

contextBridge.exposeInMainWorld('ClipCut', {
  elegirCarpeta: () => ipcRenderer.invoke('elegir-carpeta'),
  abrirEnExplorador: (ruta) => ipcRenderer.invoke('abrir-en-explorador', ruta),
  abrirRuta: (ruta) => ipcRenderer.invoke('abrir-ruta', ruta),
  existe: (ruta) => ipcRenderer.invoke('existe', ruta),
  leerArchivoBytes: (ruta) => ipcRenderer.invoke('leer-archivo-bytes', ruta),
  /* v9.0: guardarMp4 intercepta nuestro marker de 12 bytes y, en vez de
     escribir bytes, llama a recortador-finalizar-stream para mover el
     archivo temporal al destino final. Si no es nuestro marker, se
     comporta exactamente como antes. */
  guardarMp4: async (p) => {
    const b = p && p.bytes;
    if (_esMarkerStream(b)) {
      const markerId = _leerIdDelMarker(b);
      const st = _streamsRec.get(markerId);
      if (st) {
        try {
          /* esperamos a que todas las escrituras pendientes terminen */
          while (st.escrituras.length) {
            const batch = st.escrituras.splice(0);
            await Promise.all(batch);
          }
        } catch (e) {
          _streamsRec.delete(markerId);
          throw new Error('fallo al escribir el vídeo a disco: ' + (e.message || e));
        }
        try {
          const r = await ipcRenderer.invoke('recortador-finalizar-stream', {
            sid: st.sid, carpeta: p.carpeta, nombreBase: p.nombreBase
          });
          _streamsRec.delete(markerId);
          return r;
        } catch (e) {
          _streamsRec.delete(markerId);
          throw e;
        }
      }
      return { ok: false, error: 'stream no encontrado para marker ' + markerId };
    }
    return ipcRenderer.invoke('guardar-mp4', p);
  },
  descargarUrl: (url) => ipcRenderer.invoke('descargar-url', { url }),
  onUrlProgreso: (cb) => ipcRenderer.on('url-progreso', (_e, d) => cb(d)),
  leerPortapapeles: () => ipcRenderer.invoke('leer-portapapeles'),
  dirDescargasUrl: () => ipcRenderer.invoke('dir-descargas-url'),
  vaciarDescargasUrl: () => ipcRenderer.invoke('vaciar-descargas-url'),
  tamDescargasUrl: () => ipcRenderer.invoke('tam-descargas-url'),
  tituloUrl: (url) => ipcRenderer.invoke('titulo-url', { url }),
  buscarImagenes: (opts) => ipcRenderer.invoke('buscar-imagenes', opts),
  onImgProgreso: (cb) => ipcRenderer.on('img-progreso', (_e, d) => cb(d)),
  borrarImagen: (ruta) => ipcRenderer.invoke('borrar-imagen', ruta),
  listarImagenesCarpeta: (carpeta) => ipcRenderer.invoke('listar-imagenes-carpeta', carpeta),
  carpetaDescargasSistema: () => ipcRenderer.invoke('carpeta-descargas-sistema'),
  tamCacheTotal: () => ipcRenderer.invoke('tam-cache-total'),
  borrarCacheTotal: () => ipcRenderer.invoke('borrar-cache-total'),
  onDetectarTextoImagen: (cb) => ipcRenderer.on('detectar-texto-imagen', (_e, d) => cb(d)),
  responderDetectarTexto: (id, pct, detalle) => ipcRenderer.send('respuesta-detectar-texto', { id, pct, detalle }),
  leerModeloOcr: (nombre) => ipcRenderer.invoke('leer-modelo-ocr', nombre),
  /* v10.16: puentes para el detector de cara estricto. detector-cara.js
     escucha estos eventos, hace el trabajo con face-api, y responde por los
     canales inversos. */
  onDetCaraRefSet: (cb) => ipcRenderer.on('det-cara-ref-set', (_e, d) => cb(d)),
  responderDetCaraRef: (ok, msg) => ipcRenderer.send('det-cara-ref-resp', { ok, msg }),
  onDetCaraVerificar: (cb) => ipcRenderer.on('det-cara-verificar', (_e, d) => cb(d)),
  responderDetCaraVerificar: (id, dist, info) => ipcRenderer.send('det-cara-verificar-resp', { id, dist, info }),
  editorAbrirVentana: (opts) => ipcRenderer.invoke('editor-abrir-ventana', opts),
  editorRutaDescargas: () => ipcRenderer.invoke('carpeta-descargas-sistema'),
  editorElegirCarpeta: () => ipcRenderer.invoke('elegir-carpeta'),
  editorListarCarpeta: (ruta) => ipcRenderer.invoke('editor-listar-carpeta', ruta),
  editorCrearCarpeta: (ruta) => ipcRenderer.invoke('editor-crear-carpeta', ruta),
  editorEscribirArchivoBytes: (ruta, bytes) => ipcRenderer.invoke('editor-escribir-archivo', { ruta, bytes }),
  /* v10.33: el editor manda los fotogramas (JPEG concatenados) y FFmpeg los
     codifica a MP4 H264 por software -> no hay el congelado del codificador de
     Electron. Solo lo usan los clips de IMAGEN. */
  editorFfmpegEncode: (opts) => ipcRenderer.invoke('editor-ffmpeg-encode', opts),
  editorLeerArchivoBytes: (ruta) => ipcRenderer.invoke('leer-archivo-bytes', ruta),
  editorExiste: (ruta) => ipcRenderer.invoke('editor-existe-ruta', ruta),
  diagLog: (linea) => ipcRenderer.invoke('editor-diag-log', linea),
  recDiagLog: (linea) => ipcRenderer.invoke('recortador-diag-log', linea),
  editorArchivoTamano: (ruta) => ipcRenderer.invoke('editor-archivo-tamano', ruta),
  editorLeerChunk: (ruta, offset, length) => ipcRenderer.invoke('editor-leer-chunk', { ruta, offset, length }),
  editorAbrirEnExplorador: (ruta) => ipcRenderer.invoke('abrir-en-explorador', ruta),
  editorAbrirRuta: (ruta) => ipcRenderer.invoke('abrir-ruta', ruta),
  /* v9.0: streaming del recortador. El renderer pasa su propio markerId
     (contador local) para que podamos asociar escrituras con el stream. */
  recortadorAbrirStream: async (markerId) => {
    const sid = await ipcRenderer.invoke('recortador-abrir-stream');
    _streamsRec.set(markerId, { sid, escrituras: [] });
    return true;
  },
  recortadorEscribirStream: (markerId, bytes, pos) => {
    const st = _streamsRec.get(markerId);
    if (!st) return Promise.reject(new Error('stream no encontrado para markerId=' + markerId));
    const p = ipcRenderer.invoke('recortador-escribir-stream', { sid: st.sid, bytes, pos });
    st.escrituras.push(p);
    return p;
  },
  /* v9.7: resumen por fuente al terminar la descarga de imágenes */
  onResumenFuentes: (cb) => ipcRenderer.on('img-resumen-fuentes', (_e, d) => cb(d)),
  recortadorAbortarStream: (markerId) => {
    const st = _streamsRec.get(markerId);
    _streamsRec.delete(markerId);
    if (!st) return Promise.resolve({ ok: true, noExistia: true });
    return ipcRenderer.invoke('recortador-abortar-stream', { sid: st.sid });
  }
});
