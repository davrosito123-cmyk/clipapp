/* ClipCut v13.0 - ACTUALIZADOR AUTOMATICO desde GitHub.

   Como funciona (Diego no tiene que tocar nada):
   1. Al abrir ClipCut (y cada 4 horas si sigue abierta) mira en GitHub
      si hay una version mas nueva: rama "actualizacion" -> version.json
   2. Si la hay, baja SOLO el app.asar nuevo (~50 MB) en segundo plano,
      junto al actual, como "app.asar.nuevo". Comprueba tamano, huella
      SHA-256 y que sea un asar valido. Si algo no cuadra, lo borra y
      sigue con la version de siempre.
   3. Muestra un aviso abajo: "Version nueva lista" con boton
      "Reiniciar ahora". Si no lo toca, se aplica sola la proxima vez
      que abra ClipCut (tarda 2-3 segundos mas en abrir esa vez).
   4. Para aplicarla, un ayudante (el mismo ClipCut.exe en modo node,
      nada nuevo que Windows tenga que aprobar) espera a que ClipCut se
      cierre, guarda el asar viejo como "app.asar.anterior", pone el
      nuevo y vuelve a abrir ClipCut.
   5. RED DE SEGURIDAD: si la version nueva no llega a abrir su ventana
      en 2 minutos, el ayudante la cierra, devuelve el asar anterior,
      vuelve a abrir la version vieja y marca esa version como "omitida"
      para no intentarlo en bucle.

   No toca nada del recortador, descargador, editor ni imagenes: todo vive
   en este archivo y en 3 lineas de main.js. */
'use strict';
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const electron = require('electron');
const app = electron.app;

let fs;
try { fs = require('original-fs'); } catch (e) { fs = require('fs'); }

const REPO = 'davrosito123-cmyk/clipapp';
/* Canal de actualizaciones: la rama "actualizacion" del repo, con solo 2
   archivos: version.json y app-X.Y.Z.asar (nombre distinto en cada version,
   asi ninguna cache puede mezclar un asar viejo con un version.json nuevo). */
const BASE = 'https://raw.githubusercontent.com/' + REPO + '/actualizacion/';
const URL_VERSION = BASE + 'version.json';
function nombreAsar(v) { return 'app-' + v + '.asar'; }
function urlAsar(v) { return BASE + nombreAsar(v) + '?v=' + v; }

const CADA_MS = 4 * 60 * 60 * 1000;
const ESPERA_PRIMERA_MS = 8000;

/* ---------- rutas ---------- */
function dirRes() { return process.resourcesPath; }
function dirDatos() { return app.getPath('userData'); }
const R = {
  asar: () => path.join(dirRes(), 'app.asar'),
  nuevo: () => path.join(dirRes(), 'app.asar.nuevo'),
  tmp: () => path.join(dirRes(), 'app.asar.descargando'),
  anterior: () => path.join(dirRes(), 'app.asar.anterior'),
  info: () => path.join(dirDatos(), 'actualizacion_lista.json'),
  ok: () => path.join(dirDatos(), 'actualizacion_arranque_ok.txt'),
  vivo: () => path.join(dirDatos(), 'actualizacion_ayudante_vivo.txt'),
  cancelar: () => path.join(dirDatos(), 'actualizacion_cancelar.txt'),
  omitidas: () => path.join(dirDatos(), 'actualizacion_omitidas.json'),
  log: () => path.join(dirDatos(), 'clipcut_actualizador.txt')
};

/* ---------- utilidades ---------- */
function log(msg) {
  try {
    const p = R.log();
    try { if (fs.statSync(p).size > 512 * 1024) fs.unlinkSync(p); } catch (e) {}
    fs.appendFileSync(p, new Date().toISOString() + '  ' + msg + '\r\n');
  } catch (e) {}
  try { console.log('[actualizador]', msg); } catch (e) {}
}
function borrar(p) { try { fs.unlinkSync(p); } catch (e) {} }
function existe(p) { try { fs.statSync(p); return true; } catch (e) { return false; } }
function leerJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; } }
function dormir(ms) { return new Promise(r => setTimeout(r, ms)); }

function compararVersiones(a, b) {
  const pa = String(a || '0').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '0').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}
function versionActual() { return app.getVersion(); }
function versionValida(v) { return typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v); }

function omitidas() { const o = leerJson(R.omitidas()); return Array.isArray(o) ? o : []; }

function sha256Archivo(p) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

/* Un app.asar valido empieza con un encabezado JSON que lista sus
   archivos. Comprobamos que adentro esten package.json y src/main.js:
   asi nunca se instala una pagina de error o un archivo cortado. */
function asarPareceValido(p) {
  try {
    const fd = fs.openSync(p, 'r');
    try {
      const cab = Buffer.alloc(16);
      if (fs.readSync(fd, cab, 0, 16, 0) !== 16) return false;
      const largoJson = cab.readUInt32LE(12);
      if (largoJson < 20 || largoJson > 64 * 1024 * 1024) return false;
      const js = Buffer.alloc(largoJson);
      if (fs.readSync(fd, js, 0, largoJson, 16) !== largoJson) return false;
      const h = JSON.parse(js.toString('utf8'));
      return !!(h && h.files && h.files['package.json'] && h.files.src &&
        h.files.src.files && h.files.src.files['main.js']);
    } finally { fs.closeSync(fd); }
  } catch (e) { return false; }
}

async function traer(url, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => { try { ctl.abort(); } catch (e) {} }, ms);
  try {
    const f = (electron.net && typeof electron.net.fetch === 'function')
      ? electron.net.fetch.bind(electron.net) : fetch;
    const res = await f(url, { signal: ctl.signal, cache: 'no-store', redirect: 'follow' });
    return { res, cancelarTimer: () => clearTimeout(t) };
  } catch (e) { clearTimeout(t); throw e; }
}

/* ---------- estado y aviso en pantalla ---------- */
let _ventana = () => null;
let _estado = { fase: 'nada' };
let _buscando = false;

function avisar() {
  const w = _ventana();
  if (!w || w.isDestroyed()) return;
  if (_estado.fase !== 'lista') return;
  const texto = 'Version nueva v' + _estado.version + ' lista. Se instala sola la proxima vez que abras ClipCut.';
  const js = `(function(){try{
    var id='clipcut-aviso-actualizacion';
    var d=document.getElementById(id);
    if(!d){d=document.createElement('div');d.id=id;
      d.style.cssText='position:fixed;left:14px;bottom:14px;z-index:2147483000;background:#11301c;color:#d6f5df;border:1px solid #2ea043;border-radius:10px;padding:10px 12px;font:13px system-ui,Segoe UI,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.45);display:flex;gap:10px;align-items:center;max-width:520px';
      var s=document.createElement('span');s.className='t';d.appendChild(s);
      var b=document.createElement('button');b.textContent='Reiniciar ahora';
      b.style.cssText='background:#2ea043;color:#fff;border:0;border-radius:7px;padding:6px 10px;font-weight:600;cursor:pointer;white-space:nowrap';
      b.onclick=function(){console.warn('[CLIPCUT-ACTUALIZAR-AHORA]');};
      d.appendChild(b);
      var x=document.createElement('button');x.textContent='x';x.title='Ocultar';
      x.style.cssText='background:transparent;color:#9fd3ae;border:0;cursor:pointer;font-size:14px';
      x.onclick=function(){d.remove();};d.appendChild(x);
      document.body.appendChild(d);}
    d.querySelector('.t').textContent=${JSON.stringify(texto)};
  }catch(e){}})();`;
  w.webContents.executeJavaScript(js).catch(() => {});
}

/* Muestra la version real (package.json) en el titulo y el pie, para que
   cada actualizacion se vea sin tocar index.html. */
function pintarVersion() {
  const w = _ventana();
  if (!w || w.isDestroyed()) return;
  const v = 'v' + versionActual().replace(/\.0$/, '');
  const js = `(function(){try{
    var h=document.querySelector('h1 span[style*="0.6em"]'); if(h) h.textContent=${JSON.stringify(v)};
    var f=document.getElementById('version'); if(f) f.textContent=${JSON.stringify('ClipCut ' + v)};
  }catch(e){}})();`;
  w.webContents.executeJavaScript(js).catch(() => {});
}

/* ---------- buscar y bajar ---------- */
function limpiarPendiente() {
  borrar(R.nuevo()); borrar(R.tmp()); borrar(R.info());
}

function pendienteValido() {
  const info = leerJson(R.info());
  if (!info || !versionValida(info.version)) return null;
  if (compararVersiones(info.version, versionActual()) <= 0) return null;
  if (omitidas().includes(info.version)) return null;
  if (!existe(R.nuevo())) return null;
  try { if (fs.statSync(R.nuevo()).size !== info.size) return null; } catch (e) { return null; }
  return info;
}

async function buscarYBajar() {
  if (_buscando) return;
  _buscando = true;
  try {
    let meta;
    {
      const { res, cancelarTimer } = await traer(URL_VERSION + '?t=' + Date.now(), 20000);
      try {
        if (!res.ok) { log('version.json no disponible (HTTP ' + res.status + ')'); return; }
        meta = await res.json();
      } finally { cancelarTimer(); }
    }
    if (!meta || !versionValida(meta.version) || !/^[0-9a-f]{64}$/.test(String(meta.sha256 || '')) ||
        !(meta.size > 1000000) || meta.archivo !== nombreAsar(meta.version)) { log('version.json raro, se ignora'); return; }
    if (compararVersiones(meta.version, versionActual()) <= 0) { log('al dia (v' + versionActual() + ')'); return; }
    if (omitidas().includes(meta.version)) { log('v' + meta.version + ' omitida (fallo antes)'); return; }

    const ya = pendienteValido();
    if (ya && ya.version === meta.version && ya.sha256 === meta.sha256) {
      _estado = { fase: 'lista', version: meta.version }; avisar(); return;
    }
    limpiarPendiente();

    log('bajando v' + meta.version + ' (' + meta.size + ' bytes)');
    _estado = { fase: 'bajando', version: meta.version };
    const { res, cancelarTimer } = await traer(urlAsar(meta.version), 30 * 60 * 1000);
    const h = crypto.createHash('sha256');
    let total = 0;
    const fd = fs.openSync(R.tmp(), 'w');
    try {
      if (!res.ok || !res.body) throw new Error('HTTP ' + res.status);
      const lector = res.body.getReader();
      for (;;) {
        const { done, value } = await lector.read();
        if (done) break;
        const b = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        h.update(b);
        total += b.length;
        if (total > meta.size) throw new Error('mas grande de lo esperado');
        let off = 0;
        while (off < b.length) off += fs.writeSync(fd, b, off, b.length - off);
      }
    } catch (e) {
      try { fs.closeSync(fd); } catch (_) {}
      cancelarTimer(); borrar(R.tmp());
      throw e;
    }
    fs.closeSync(fd);
    cancelarTimer();
    const huella = h.digest('hex');
    if (total !== meta.size || huella !== meta.sha256) {
      borrar(R.tmp());
      throw new Error('descarga no coincide (bytes ' + total + ', huella ' + huella.slice(0, 12) + ')');
    }
    if (!asarPareceValido(R.tmp())) { borrar(R.tmp()); throw new Error('el archivo bajado no es un app.asar valido'); }
    fs.renameSync(R.tmp(), R.nuevo());
    fs.writeFileSync(R.info(), JSON.stringify({ version: meta.version, sha256: meta.sha256, size: meta.size, notas: meta.notas || '' }));
    log('v' + meta.version + ' lista para instalar');
    _estado = { fase: 'lista', version: meta.version };
    avisar();
  } catch (e) {
    log('no se pudo buscar/bajar: ' + (e && e.message || e));
    if (_estado.fase === 'bajando') _estado = { fase: 'nada' };
  } finally {
    _buscando = false;
  }
}

/* ---------- aplicar (con ayudante) ---------- */
const CODIGO_AYUDANTE = String.raw`'use strict';
let fs; try { fs = require('original-fs'); } catch (e) { fs = require('fs'); }
try { process.noAsar = true; } catch (e) {}
const { spawn, spawnSync } = require('child_process');
const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
function log(m) { try { fs.appendFileSync(cfg.log, new Date().toISOString() + '  [ayudante] ' + m + '\r\n'); } catch (e) {} }
function existe(p) { try { fs.statSync(p); return true; } catch (e) { return false; } }
function borrar(p) { try { fs.unlinkSync(p); } catch (e) {} }
function dormir(ms) { return new Promise(r => setTimeout(r, ms)); }
function vivo(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
async function conReintentos(nombre, fn) {
  let ult;
  for (let i = 0; i < 60; i++) { try { fn(); return true; } catch (e) { ult = e; await dormir(500); } }
  log(nombre + ' fallo: ' + (ult && ult.message)); return false;
}
function abrir() {
  const env = Object.assign({}, process.env);
  delete env.ELECTRON_RUN_AS_NODE;
  const c = spawn(cfg.exe, [], { detached: true, stdio: 'ignore', env, cwd: cfg.dirExe });
  c.unref();
  return c.pid;
}
function matar(pid) {
  if (!pid) return;
  if (process.platform === 'win32') { try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }); } catch (e) {} }
  else { try { process.kill(pid, 'SIGKILL'); } catch (e) {} }
}
(async () => {
  try {
    fs.writeFileSync(cfg.vivo, String(process.pid));
    log('esperando a que se cierre ClipCut (pid ' + cfg.pid + ')');
    for (let i = 0; i < 480 && vivo(cfg.pid); i++) await dormir(250);
    if (vivo(cfg.pid)) { log('ClipCut sigue abierto despues de 2 min; se intentara la proxima vez'); return; }
    await dormir(1200);
    if (existe(cfg.cancelar)) { log('cancelado'); borrar(cfg.cancelar); return; }
    if (!existe(cfg.nuevo)) { log('no hay asar nuevo, nada que hacer'); if (cfg.reabrir) abrir(); return; }
    borrar(cfg.ok);
    const okCopia = await conReintentos('copiar anterior', () => fs.copyFileSync(cfg.asar, cfg.anterior));
    if (!okCopia) { log('no se pudo respaldar, se deja todo como estaba'); abrir(); return; }
    const okCambio = await conReintentos('poner nuevo', () => fs.renameSync(cfg.nuevo, cfg.asar));
    if (!okCambio) {
      if (!existe(cfg.asar)) await conReintentos('restaurar', () => fs.copyFileSync(cfg.anterior, cfg.asar));
      log('no se pudo cambiar el asar, se abre la version de siempre'); abrir(); return;
    }
    log('asar cambiado a v' + cfg.version + ', abriendo');
    const pidNuevo = abrir();
    for (let i = 0; i < 120; i++) {
      await dormir(1000);
      if (existe(cfg.ok)) {
        let v = ''; try { v = fs.readFileSync(cfg.ok, 'utf8').trim(); } catch (e) {}
        if (v === cfg.version) { log('v' + cfg.version + ' arranco bien'); borrar(cfg.info); return; }
      }
    }
    log('v' + cfg.version + ' no arranco en 2 min: VOLVIENDO a la anterior');
    matar(pidNuevo);
    await dormir(2500);
    const okVuelta = await conReintentos('volver anterior', () => fs.copyFileSync(cfg.anterior, cfg.asar));
    try {
      let om = []; try { om = JSON.parse(fs.readFileSync(cfg.omitidas, 'utf8')); } catch (e) {}
      if (!Array.isArray(om)) om = [];
      if (!om.includes(cfg.version)) om.push(cfg.version);
      fs.writeFileSync(cfg.omitidas, JSON.stringify(om));
    } catch (e) {}
    borrar(cfg.info);
    log(okVuelta ? 'version anterior restaurada' : 'NO se pudo restaurar (queda app.asar.anterior a mano)');
    abrir();
  } catch (e) { log('error: ' + (e && e.stack || e)); }
})();
`;

/* Lanza el ayudante y espera su senal de vida. Devuelve true si se puede
   cerrar ClipCut para que el ayudante haga el cambio. */
async function lanzarAyudante(info, reabrir) {
  borrar(R.vivo()); borrar(R.cancelar());
  const dirTmp = app.getPath('temp');
  const marca = Date.now();
  const rutaJs = path.join(dirTmp, 'clipcut_ayudante_' + marca + '.js');
  const rutaCfg = path.join(dirTmp, 'clipcut_ayudante_' + marca + '.json');
  const cfg = {
    pid: process.pid, exe: process.execPath, dirExe: path.dirname(process.execPath),
    asar: R.asar(), nuevo: R.nuevo(), anterior: R.anterior(), info: R.info(),
    ok: R.ok(), vivo: R.vivo(), cancelar: R.cancelar(), omitidas: R.omitidas(),
    log: R.log(), version: info.version, reabrir: !!reabrir
  };
  fs.writeFileSync(rutaJs, CODIGO_AYUDANTE);
  fs.writeFileSync(rutaCfg, JSON.stringify(cfg));
  const env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' });
  try {
    const c = spawn(process.execPath, [rutaJs, rutaCfg], {
      detached: true, stdio: 'ignore', windowsHide: true, env, cwd: dirTmp
    });
    c.on('error', e => log('ayudante no arranco: ' + e.message));
    c.unref();
  } catch (e) { log('ayudante no arranco: ' + e.message); return false; }
  for (let i = 0; i < 40; i++) {
    await dormir(150);
    if (existe(R.vivo())) return true;
  }
  /* no dio senal: lo cancelamos por si arranca tarde, y seguimos normal */
  try { fs.writeFileSync(R.cancelar(), '1'); } catch (e) {}
  log('el ayudante no respondio; se sigue con la version actual');
  return false;
}

/* Llamar ANTES de crear la ventana. Si hay una version ya bajada y
   verificada, lanza el ayudante y devuelve true: main.js no debe abrir
   ventana (ClipCut se cierra y el ayudante la reabre ya actualizada). */
async function aplicarPendienteAlArrancar() {
  try {
    if (!app.isPackaged) return false;
    const info = leerJson(R.info());
    if (!info) { borrar(R.nuevo()); borrar(R.tmp()); return false; }
    if (versionValida(info.version) && compararVersiones(info.version, versionActual()) <= 0) {
      log('v' + versionActual() + ' ya instalada'); limpiarPendiente(); return false;
    }
    const valido = pendienteValido();
    if (!valido) { log('pendiente descartado (viejo, omitido o incompleto)'); limpiarPendiente(); return false; }
    if (sha256Archivo(R.nuevo()) !== valido.sha256 || !asarPareceValido(R.nuevo())) {
      log('pendiente con huella mala, se borra'); limpiarPendiente(); return false;
    }
    log('aplicando v' + valido.version + ' al arrancar');
    const ok = await lanzarAyudante(valido, true);
    if (!ok) return false;
    app.quit();
    return true;
  } catch (e) {
    log('error al aplicar al arrancar: ' + (e && e.message || e));
    return false;
  }
}

async function reiniciarAhora() {
  const info = pendienteValido();
  if (!info) return;
  const w = _ventana();
  try {
    const r = await electron.dialog.showMessageBox(w && !w.isDestroyed() ? w : undefined, {
      type: 'question', buttons: ['Reiniciar ahora', 'Despues'], defaultId: 0, cancelId: 1,
      title: 'Actualizar ClipCut',
      message: 'ClipCut se cerrara y se abrira ya en v' + info.version + '.',
      detail: 'Si estas recortando, descargando o editando algo, eso se corta. Si prefieres, elige "Despues" y se actualiza sola la proxima vez que abras ClipCut.'
    });
    if (r.response !== 0) return;
  } catch (e) {}
  if (sha256Archivo(R.nuevo()) !== info.sha256) { limpiarPendiente(); return; }
  if (await lanzarAyudante(info, true)) app.quit();
}

/* La ventana principal termino de cargar: avisamos al ayudante que esta
   version arranco bien (si no, en 2 min vuelve a la anterior). */
function marcarArranqueOk() {
  try { fs.writeFileSync(R.ok(), versionActual()); } catch (e) {}
}

function iniciar(obtenerVentana) {
  _ventana = obtenerVentana || (() => null);
  const w = _ventana();
  if (w && !w.isDestroyed()) {
    w.webContents.on('did-finish-load', () => { marcarArranqueOk(); pintarVersion(); avisar(); });
    w.webContents.on('console-message', (e, _nivel, msg) => {
      const m = typeof msg === 'string' ? msg : (e && typeof e.message === 'string' ? e.message : '');
      if (m.indexOf('[CLIPCUT-ACTUALIZAR-AHORA]') !== -1) reiniciarAhora();
    });
  }
  if (!app.isPackaged) return;
  borrar(R.tmp());
  setTimeout(buscarYBajar, ESPERA_PRIMERA_MS);
  setInterval(buscarYBajar, CADA_MS);
}

module.exports = {
  iniciar, aplicarPendienteAlArrancar, marcarArranqueOk,
  /* para pruebas */
  _interno: { compararVersiones, asarPareceValido, sha256Archivo, buscarYBajar, pendienteValido,
    lanzarAyudante, CODIGO_AYUDANTE, R, estado: () => _estado }
};
