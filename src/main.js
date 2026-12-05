/* ClipCut - proceso principal */
'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, clipboard, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');

/* v9.0: red de seguridad — más heap para el proceso renderer donde corre el muxer. */
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=8192');

/* v10.38: ACELERACIÓN POR GPU DEL CODIFICADOR DE VÍDEO.
   Prueba de Diego (mismo editor): en Chrome 74 clips/min, dentro de ClipCut
   ~14 clips/min. La causa: Chrome usa el codificador H264 por HARDWARE de la
   tarjeta; Electron, por defecto, pone la GPU en lista negra para codificar y
   cae a SOFTWARE. Estos flags le dicen a Chromium que ignore esa lista negra y
   use la GPU, para que el editor integrado vaya a la velocidad del standalone.
   Es solo un ajuste de arranque; si en algún equipo diera problema de vídeo,
   es reversible quitándolo. No toca el recortador ni el descargador. */
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');

const esDesarrollo = !app.isPackaged;
const dirBin = esDesarrollo
  ? path.join(__dirname, '..', 'bin', 'win')
  : path.join(process.resourcesPath, 'bin');

const EXE_YTDLP = path.join(dirBin, 'yt-dlp.exe');
const EXE_FFMPEG = path.join(dirBin, 'ffmpeg.exe');

const dirDescargas = path.join(app.getPath('userData'), 'descargas-url');
try { fs.mkdirSync(dirDescargas, { recursive: true }); } catch (e) {}

/* v9.0: carpeta de archivos temporales del streaming del recortador. */
const dirStreamingRec = path.join(app.getPath('userData'), 'streaming-recortador');
try { fs.mkdirSync(dirStreamingRec, { recursive: true }); } catch (e) {}

/* ============================================================
   v11.0 — DESCARGAS MAS ESTABLES EN CUALQUIER PC O LAPTOP
   (reconstruido limpio sobre v10.43; solo toca el descargador)
   ------------------------------------------------------------
   La laptop fallaba al 3er/4to video con el error del "bot".
   Dos razones: (1) el descargador iba muy agresivo (10 conexiones
   a la vez, sin pausas) y (2) YouTube mira la red/IP. No podemos
   cambiar lo que YouTube piensa de una red, pero SI podemos pedir
   con mas calma y recuperarnos solos de un limite. Y lo mas fuerte:
   usar un archivo de cookies de YouTube logueado. ============ */
function buscarArchivoCookies() {
  const dirs = [];
  try { dirs.push(app.getPath('downloads')); } catch (e) {}
  try { dirs.push(app.getPath('desktop')); } catch (e) {}
  try { dirs.push(app.getPath('userData')); } catch (e) {}
  const nombres = ['clipcut_cookies.txt', 'cookies.txt', 'youtube_cookies.txt', 'youtube.com_cookies.txt', 'www.youtube.com_cookies.txt'];
  for (const d of dirs) {
    for (const n of nombres) {
      const p = path.join(d, n);
      try { if (fs.existsSync(p) && fs.statSync(p).size > 50) return p; } catch (e) {}
    }
  }
  try {
    const dl = app.getPath('downloads');
    const f = fs.readdirSync(dl).find(n => /cookies.*\.txt$/i.test(n));
    if (f) { const p = path.join(dl, f); if (fs.statSync(p).size > 50) return p; }
  } catch (e) {}
  return null;
}
/* Ritmo ADAPTATIVO entre descargas: solo pesa si ya hubo un bloqueo
   (enfriamiento > 0). En una PC sana se queda en 0 y no espera nada. */
let _ultimaDescargaFin = 0;
let _enfriamientoSeg = 0;
function _esBloqueoYT(m) {
  return /not a bot|confirm you'?re|sign ?in|too many requests|429|rate|throttl|temporarily|unavailable|403|Forbidden/i.test(m || '');
}
/* v11.8: ¿ese navegador esta instalado en esta PC? Asi el rescate con cookies
   NO prueba navegadores que no tienes (que daban errores confusos tipo "could
   not find firefox cookies database"). */
function _navegadorInstalado(nav) {
  try {
    const LA = process.env.LOCALAPPDATA || '';
    const AP = process.env.APPDATA || '';
    const rutas = {
      chrome:   path.join(LA, 'Google', 'Chrome', 'User Data'),
      edge:     path.join(LA, 'Microsoft', 'Edge', 'User Data'),
      brave:    path.join(LA, 'BraveSoftware', 'Brave-Browser', 'User Data'),
      opera:    path.join(AP, 'Opera Software', 'Opera Stable'),
      vivaldi:  path.join(LA, 'Vivaldi', 'User Data'),
      chromium: path.join(LA, 'Chromium', 'User Data'),
      firefox:  path.join(AP, 'Mozilla', 'Firefox', 'Profiles')
    };
    const p = rutas[nav];
    return p ? fs.existsSync(p) : true;
  } catch (e) { return true; }
}

let ventana = null;

function crearVentana() {
  ventana = new BrowserWindow({
    width: 1180,
    height: 880,
    minWidth: 920,
    minHeight: 680,
    backgroundColor: '#06080c',
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'recursos', 'icono.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,  // no frenar al minimizar
      /* v10.11: hace que el preload también corra dentro del <iframe>
         del editor, inyectándole window.ClipCut.* y permitiendo que
         puente-electron.js funcione sin ventana nueva. */
      nodeIntegrationInSubFrames: true
    }
  });
  Menu.setApplicationMenu(null);
  ventana.webContents.on('console-message', (_e, level, msg) => { if (level >= 2) console.log('[JS]', msg); });
  ventana.webContents.on('did-fail-load', (_e, c, d) => console.log('[LOAD-FAIL]', c, d));
  ventana.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  ventana.on('closed', () => { ventana = null; });
}

/* v11.9: al arrancar, actualiza yt-dlp en segundo plano (best-effort). Asi la
   app esquiva SOLA los bloqueos futuros de YouTube sin que tengas que tocar
   nada ni cambiar binarios a mano. Si no hay internet o falla, se queda con el
   yt-dlp actual y no pasa absolutamente nada. No bloquea el arranque. */
function autoActualizarYtdlp() {
  try {
    if (!fs.existsSync(EXE_YTDLP)) return;
    const envU = Object.assign({}, process.env, { PATH: dirBin + path.delimiter + (process.env.PATH || '') });
    const p = spawn(EXE_YTDLP, ['-U'], { windowsHide: true, env: envU });
    let salida = '';
    p.stdout.on('data', d => { salida += d.toString(); });
    p.stderr.on('data', d => { salida += d.toString(); });
    const t = setTimeout(() => { try { p.kill(); } catch (e) {} }, 90000);
    p.on('close', () => { clearTimeout(t); try { console.log('[yt-dlp -U]', salida.slice(-300)); } catch (e) {} });
    p.on('error', () => { clearTimeout(t); });
  } catch (e) {}
}

/* v13.0: actualizador automatico desde GitHub (src/actualizador.js).
   Si ya hay una version nueva bajada y verificada, se aplica aqui mismo:
   ClipCut se cierra y el ayudante la reabre actualizada en 2-3 segundos.
   Si algo falla, se abre normal con la version de siempre. */
const actualizador = require('./actualizador');
app.whenReady().then(async () => {
  let aplicando = false;
  try { aplicando = await actualizador.aplicarPendienteAlArrancar(); } catch (e) { aplicando = false; }
  if (aplicando) return;
  crearVentana();
  try { actualizador.iniciar(() => ventana); } catch (e) { console.log('[actualizador] no inicio:', e && e.message); }
  autoActualizarYtdlp();
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (!ventana) crearVentana(); });

/* ================= puentes ================= */

ipcMain.handle('elegir-carpeta', async () => {
  const r = await dialog.showOpenDialog(ventana, { properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('abrir-en-explorador', async (_e, ruta) => {
  if (ruta) shell.showItemInFolder(ruta);
  return true;
});

ipcMain.handle('existe', async (_e, ruta) => {
  try { return fs.statSync(ruta).isFile(); } catch (e) { return false; }
});

/* Lee un archivo del disco y devuelve sus bytes al renderer.
   Usado para traer al renderer el vídeo descargado por yt-dlp sin depender
   de fetch('file://...') que algunas versiones recientes de Electron bloquean. */
ipcMain.handle('leer-archivo-bytes', async (_e, ruta) => {
  try {
    const data = fs.readFileSync(ruta);
    return data;
  } catch (e) {
    throw new Error('no he podido leer el archivo descargado: ' + (e.message || e));
  }
});

/* v11.3: lectura de archivos GRANDES por TROZOS. Node no puede leer de un
   tiron un archivo de mas de 2 GiB (fs.readFileSync peta con "File size is
   greater than 2 GiB"). El editor usa esto para leer un video crudo grande
   (p.ej. 2.9 GB) en pedazos y armarlo como Blob en el renderer. */
ipcMain.handle('editor-archivo-tamano', async (_e, ruta) => {
  try { return fs.statSync(ruta).size; } catch (e) { return -1; }
});
ipcMain.handle('editor-leer-chunk', async (_e, { ruta, offset, length }) => {
  let fd = null;
  try {
    fd = fs.openSync(ruta, 'r');
    const buf = Buffer.allocUnsafe(length);
    const leidos = fs.readSync(fd, buf, 0, length, offset);
    return leidos === length ? buf : buf.subarray(0, leidos);
  } catch (e) {
    throw new Error('no he podido leer un trozo de ' + ruta + ': ' + (e.message || e));
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (e) {} }
  }
});

/* Guarda un blob del renderer (como Uint8Array) a disco. Si existe, pregunta. */
ipcMain.handle('guardar-mp4', async (_e, { bytes, carpeta, nombreBase }) => {
  const safe = (nombreBase || 'recortado').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'recortado';
  /* v12.2: crea la carpeta si no existe (ej.: "VF1" que Diego nombro y aun no
     tenia imagenes), para que el video final nunca falle al guardarse. */
  try { fs.mkdirSync(carpeta, { recursive: true }); } catch (e) {}
  let ruta = path.join(carpeta, safe + '.mp4');
  if (fs.existsSync(ruta)) {
    const r = await dialog.showMessageBox(ventana, {
      type: 'question',
      buttons: ['Reemplazar', 'Guardar con otro nombre', 'Cancelar'],
      defaultId: 0,
      cancelId: 2,
      message: `Ya existe "${path.basename(ruta)}" en la carpeta.`,
      detail: '¿Qué quieres hacer?'
    });
    if (r.response === 2) return { cancelado: true };
    if (r.response === 1) {
      let i = 2;
      while (fs.existsSync(path.join(carpeta, `${safe}_${String(i).padStart(2,'0')}.mp4`))) i++;
      ruta = path.join(carpeta, `${safe}_${String(i).padStart(2,'0')}.mp4`);
    }
  }
  fs.writeFileSync(ruta, Buffer.from(bytes));
  return { ok: true, ruta };
});

/* Descarga de URL con yt-dlp. Devuelve la ruta local del archivo descargado. */
ipcMain.handle('descargar-url', async (_e, { url }) => {
  const marca = Date.now();
  const plantilla = path.join(dirDescargas, `url-${marca}.%(ext)s`);
  const denoPath = path.join(dirBin, 'deno.exe');
  const tieneDeno = fs.existsSync(denoPath);
  const env = Object.assign({}, process.env, {
    PATH: dirBin + path.delimiter + (process.env.PATH || '')
  });
  /* Varias estrategias (clientes) en cascada. Si una falla por bloqueo de
     YouTube, probamos la siguiente antes de rendirnos. */
  const estrategias = [
    'default,web_safari,android_vr',
    'android,ios,web_safari',
    'tv_simply,web_creator,mweb',
    'android_vr,android_producer,android'
  ];
  const navegadores = ['chrome', 'edge', 'brave', 'opera', 'vivaldi', 'chromium', 'firefox'];

  function construirArgs(playerClient, cookieNavegador, cookieArchivo, suave) {
    /* v11.9: comando CALMADO, calcado del que SI funciono en RUN_TEST (una
       sola conexion, sin troceo agresivo). Las 10 conexiones en paralelo y el
       --http-chunk-size de antes eran justo lo que YouTube veia como "bot" y
       por lo que pedia iniciar sesion en la PC principal. Mantenemos el mp4 y
       el limite 1080p que el editor necesita, pero pidiendo como humano. */
    const args = [
      '-f', 'bestvideo[height<=1080]+bestaudio/best[height<=1080]/best',
      '--merge-output-format', 'mp4',
      '--no-playlist',
      '--ffmpeg-location', dirBin,
      '--retries', '10',
      '--fragment-retries', '10',
      '--newline'
    ];
    /* 1 conexion SIEMPRE (la clave anti-bloqueo). En los reintentos tras un
       bloqueo, ademas, pausas largas para parecer aun mas humano. */
    if (suave) {
      args.push('--sleep-requests', '4', '--sleep-interval', '3', '--max-sleep-interval', '12', '--concurrent-fragments', '1');
    } else {
      args.push('--sleep-requests', '1.5', '--concurrent-fragments', '1');
    }
    args.push('--extractor-args', 'youtube:player_client=' + playerClient);
    if (tieneDeno) args.push('--extractor-args', `youtubepot-webpo:deno_path=${denoPath}`);
    if (cookieArchivo) args.push('--cookies', cookieArchivo);
    else if (cookieNavegador) args.push('--cookies-from-browser', cookieNavegador);
    args.push('-o', plantilla, url);
    return args;
  }
  function ejecutarYtdlp(args) {
    return new Promise((res, rej) => {
      const p = spawn(EXE_YTDLP, args, { windowsHide: true, env: env });
      let err = '';
      p.stdout.on('data', d => { const s = d.toString(); if (ventana) ventana.webContents.send('url-progreso', { url, linea: s }); });
      p.stderr.on('data', d => { const s = d.toString(); err += s; if (ventana) ventana.webContents.send('url-progreso', { url, linea: s }); });
      p.on('error', rej);
      p.on('close', c => c === 0 ? res() : rej(new Error('yt-dlp ' + c + ': ' + err.slice(-800))));
    });
  }
  const pideCookies = (m) => /not a bot|confirm you'?re|sign ?in|cookies|login required|age|private|members-only/i.test(m || '');

  const cookieFile = buscarArchivoCookies();

  /* v11.0: espera ADAPTATIVA desde la ultima descarga (0 si nunca hubo bloqueo). */
  if (_enfriamientoSeg > 0 && _ultimaDescargaFin > 0) {
    const falta = _enfriamientoSeg * 1000 - (Date.now() - _ultimaDescargaFin);
    if (falta > 0) {
      if (ventana) ventana.webContents.send('url-progreso', { url, linea: 'Pausa de ' + Math.ceil(falta / 1000) + 's para no gatillar el limite de YouTube...\n' });
      await new Promise(r => setTimeout(r, falta));
    }
  }

  let errFinal = '';
  let ok = false;
  const MAX_RONDAS = 3;
  for (let ronda = 0; ronda < MAX_RONDAS && !ok; ronda++) {
    const suave = ronda > 0;
    /* v11.2: el PRIMER intento va LIMPIO y rapido, SIN cookies -- es
       exactamente el comando que probamos directo y que SI baja en la laptop.
       Las cookies (si hay archivo) solo entran como respaldo en los reintentos,
       por si algun dia YouTube si pide login. Asi un cookies.txt viejo nunca
       estorba el camino que ya sabemos que funciona. */
    const ckUsar = suave ? cookieFile : null;
    if (suave && cookieFile && ventana) ventana.webContents.send('url-progreso', { url, linea: 'Reintento usando tu archivo de cookies de YouTube.\n' });
    /* 1) cascada de clientes. */
    for (let intento = 0; intento < estrategias.length && !ok; intento++) {
      try {
        await ejecutarYtdlp(construirArgs(estrategias[intento], '', ckUsar, suave));
        ok = true;
      } catch (e) {
        errFinal = e.message || String(e);
        if (ronda === 0 && intento === 0 &&
            !/403|Forbidden|unable to download|unsupported|PO ?token|signature/i.test(errFinal) &&
            !pideCookies(errFinal)) {
          ronda = MAX_RONDAS;   // error que no es bloqueo: no insistimos
          break;
        }
        if (intento < estrategias.length - 1) await new Promise(r => setTimeout(r, 4000 + intento * 2000));
      }
    }
    /* 2) respaldo: cookies del navegador instalado (aunque haya archivo). */
    if (!ok && pideCookies(errFinal)) {
      if (ventana) ventana.webContents.send('url-progreso', { url, linea: 'Probando con las cookies de tu navegador...\n' });
      for (let b = 0; b < navegadores.length && !ok; b++) {
        if (!_navegadorInstalado(navegadores[b])) continue;   // v11.8: saltar los que no tienes
        try { await ejecutarYtdlp(construirArgs(estrategias[0], navegadores[b], null, suave)); ok = true; }
        catch (e) { errFinal = e.message || String(e); }
      }
    }
    /* 3) sigue bloqueado: ESPERA LARGA y reintenta la ronda. Convierte un
       limite de YouTube ("el 4to video") en una espera, no en un fallo. */
    if (!ok && _esBloqueoYT(errFinal) && ronda < MAX_RONDAS - 1) {
      _enfriamientoSeg = Math.min(30, (_enfriamientoSeg || 10) + 10);
      const espera = 8 + ronda * 7;   // 8s, luego 15s (sin esperas eternas)
      if (ventana) ventana.webContents.send('url-progreso', { url, linea: 'YouTube esta limitando esta red. Espero ' + espera + 's y reintento (' + (ronda + 2) + '/' + MAX_RONDAS + ')...\n' });
      await new Promise(r => setTimeout(r, espera * 1000));
    }
  }

  _ultimaDescargaFin = Date.now();
  if (ok) _enfriamientoSeg = Math.max(0, _enfriamientoSeg - 10);

  if (!ok && pideCookies(errFinal)) {
    errFinal = cookieFile
      ? 'YouTube pidio iniciar sesion y ni tu archivo de cookies sirvio (puede estar vencido). Vuelve a exportar las cookies de YouTube ya logueado y reemplaza clipcut_cookies.txt en tu carpeta Descargas.'
      : 'YouTube te pidio iniciar sesion en esta PC: te marco como automatizado (pasa tras bajar varios videos seguidos desde la misma red). Solucion permanente: pon un archivo clipcut_cookies.txt (exportado de YouTube ya logueado) en tu carpeta Descargas. O espera unos minutos y reintenta.';
  }
  if (!ok) throw new Error(errFinal);
  const posibles = fs.readdirSync(dirDescargas)
    .filter(n => n.startsWith(`url-${marca}.`))
    .map(n => path.join(dirDescargas, n));
  if (!posibles.length) throw new Error('yt-dlp no bajó ningún archivo');
  return posibles[0];
});

ipcMain.on('log', (_e, msg) => { console.log('[renderer]', msg); });

/* === v1.1: utilidades para botones de limpieza, pegar, abrir === */
ipcMain.handle('abrir-ruta', async (_e, ruta) => {
  if (ruta) await shell.openPath(ruta);
  return true;
});

ipcMain.handle('leer-portapapeles', async () => {
  try { return clipboard.readText() || ''; } catch (e) { return ''; }
});

ipcMain.handle('dir-descargas-url', async () => dirDescargas);

ipcMain.handle('vaciar-descargas-url', async () => {
  let archivos = [];
  try { archivos = fs.readdirSync(dirDescargas); } catch (e) { return { ok: true, borrados: 0, bytes: 0 }; }
  if (!archivos.length) return { ok: true, borrados: 0, bytes: 0 };
  let bytes = 0;
  for (const n of archivos) {
    const p = path.join(dirDescargas, n);
    try { bytes += fs.statSync(p).size; } catch (e) {}
  }
  const r = await dialog.showMessageBox(ventana, {
    type: 'question',
    buttons: ['Borrar todo', 'Cancelar'],
    defaultId: 0,
    cancelId: 1,
    message: `Borrar ${archivos.length} archivo(s) descargado(s) por URL`,
    detail: `Ocupan ${(bytes / 1048576).toFixed(1)} MB. Esto no toca tus vídeos originales ni los montajes finales.`
  });
  if (r.response !== 0) return { ok: false, cancelado: true };
  let borrados = 0;
  for (const n of archivos) {
    try { fs.unlinkSync(path.join(dirDescargas, n)); borrados++; } catch (e) {}
  }
  return { ok: true, borrados, bytes };
});

ipcMain.handle('tam-descargas-url', async () => {
  let n = 0, bytes = 0;
  try {
    for (const nom of fs.readdirSync(dirDescargas)) {
      try { bytes += fs.statSync(path.join(dirDescargas, nom)).size; n++; } catch (e) {}
    }
  } catch (e) {}
  return { n, bytes };
});

/* ================= DESCARGADOR DE IMÁGENES (DuckDuckGo)
   ============================================================
   Flujo: busca en DDG → ordena por relación de aspecto preferida
   (16:9 → cuadrado → 9:16) y tamaño → baja N en paralelo
   → emite progreso línea a línea al renderer. */
const DDG_HOSTS = [
  'https://duckduckgo.com',
  'https://safe.duckduckgo.com',
  'https://html.duckduckgo.com'
];
/* UAs orgánicos; probamos varios para no activar bloqueos */
const UAS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:120.0) Gecko/20100101 Firefox/120.0'
];
function regexesVqd() {
  return [
    /vqd=['"]([\w\d-]+)['"]/,
    /"vqd"\s*:\s*['"]([\w\d-]+)['"]/,
    /vqd%3D([\w\d-]+)/,
    /[?&]vqd=([\w\d-]+)/,
    /vqd=(\d-\d+-\d+)/,
    /name=['"]vqd['"]\s+value=['"]([^'"]+)['"]/,
    /nrj\('([^']*vqd=[\w\d-]+[^']*)'/
  ];
}
async function ddgObtenerVqd(query, host, cookieJar, ua) {
  /* dos variantes del URL inicial */
  const urls = [
    host + '/?q=' + encodeURIComponent(query) + '&iax=images&ia=images',
    host + '/?q=' + encodeURIComponent(query) + '&iar=images',
    host + '/?q=' + encodeURIComponent(query)
  ];
  for (const url of urls) {
    try {
      const r = await fetch(url, {
        headers: {
          'User-Agent': ua,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9,es;q=0.8',
          'Cache-Control': 'no-cache',
          'Pragma': 'no-cache',
          'Cookie': cookieJar.join('; ')
        },
        redirect: 'follow'
      });
      const setCookie = r.headers.get('set-cookie') || '';
      if (setCookie) cookieJar.push(setCookie.split(';')[0]);
      const html = await r.text();
      for (const re of regexes_de_vqd) {
        const m = html.match(re);
        if (m) {
          /* algún patrón captura "...vqd=XYZ&..."; extraemos solo el valor */
          const sub = /vqd=([\w\d-]+)/.exec(m[1]);
          return sub ? sub[1] : m[1];
        }
      }
    } catch (e) {}
  }
  return null;
}
const regexes_de_vqd = regexesVqd();

/* v5.1: dominios de bancos de imágenes conocidos. Las fotos que vienen de
   estas URLs llevan marca de agua tapando media imagen — nunca sirven y se
   descartan ANTES de la descarga. No se analizan píxeles ni títulos, solo
   la URL (riesgo cero de tirar fotos buenas). */
const DOMINIOS_STOCK = [
  'gettyimages.com', 'gettyimages.co', 'media.gettyimages.',
  'shutterstock.com', 'image.shutterstock.',
  'alamy.com', 'alamy.es', 'c7.alamy.com', 'c8.alamy.com',
  'istockphoto.com', 'media.istockphoto.',
  '123rf.com', 'us.123rf.com', 'previews.123rf.',
  'dreamstime.com', 'thumbs.dreamstime.',
  'depositphotos.com', 'st.depositphotos.',
  'bigstockphoto.com', 'static.bigstockphoto.',
  'agefotostock.com', 'cdn.agefotostock.',
  'imago-images.com', 'imago-images.de',
  'stock.adobe.com', 't3.ftcdn.net', 't4.ftcdn.net',
  'canstockphoto.com',
  'photoshelter.com'
];
function urlEsStock(u) {
  if (!u) return false;
  const s = String(u).toLowerCase();
  for (const d of DOMINIOS_STOCK) if (s.includes(d)) return true;
  return false;
}

/* v6.2: dominios de THUMBNAILS DE VIDEO. Casi 100% tienen texto grande encima
   (títulos de video marketing). Se descartan ANTES de bajar. */
const DOMINIOS_THUMBNAIL = [
  'ytimg.com',            // YouTube thumbnails (i.ytimg.com, i1.ytimg.com, …)
  'img.youtube.com',
  'yt3.ggpht.com'         // avatares + thumbs de YouTube
];
function urlEsThumbnailVideo(u) {
  if (!u) return false;
  const s = String(u).toLowerCase();
  for (const d of DOMINIOS_THUMBNAIL) if (s.includes(d)) return true;
  /* patrones típicos de thumbnail URL */
  if (/\/hqdefault\.jpg|\/maxresdefault\.jpg|\/mqdefault\.jpg|\/sddefault\.jpg/.test(s)) return true;
  return false;
}

/* ============================================================
   v5.1: BING Images como fuente de respaldo. Scrapea el endpoint
   async que usa la propia web de Bing para cargar la cuadrícula.
   Devuelve objetos con el mismo shape que DDG: {image, width, height, title, source}.
   v5.2: añadido filtro de aspecto wide (16:9-ish) y ampliada la cuota.
   ============================================================ */
async function bingBuscarImagenes(query) {
  const ua = UAS[0];
  /* el endpoint /images/async devuelve HTML con <a class="iusc" m="{json}">; dentro
     del JSON vienen murl (URL de la imagen), turl (thumb), t (title), w, h.
     qft combina filtros: imagesize-large + aspect-wide (16:9 y similares). */
  const url = 'https://www.bing.com/images/async?q=' + encodeURIComponent(query)
            + '&first=1&count=150&adlt=off'
            + '&qft=%2Bfilterui%3Aimagesize-large%20%2Bfilterui%3Aaspect-wide'
            + '&layout=RowBased&mmasync=1';
  const resultados = [];
  try {
    const r = await fetch(url, {
      headers: {
        'User-Agent': ua,
        'Accept': 'text/html,application/xhtml+xml,*/*;q=0.9',
        'Accept-Language': 'en-US,en;q=0.9,es;q=0.8'
      },
      signal: AbortSignal.timeout(15000),
      redirect: 'follow'
    });
    const html = await r.text();
    /* los nodos tienen m="{&quot;murl&quot;:&quot;...&quot;,&quot;w&quot;:800,...}" */
    const re = /m="(\{[^"]+\})"/g;
    let m;
    while ((m = re.exec(html)) !== null) {
      /* el JSON viene con entidades HTML; las desentitiamos */
      const crudo = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
      let j = null;
      try { j = JSON.parse(crudo); } catch (e) { continue; }
      if (!j || !j.murl) continue;
      resultados.push({
        image: j.murl,
        thumbnail: j.turl || '',
        width: parseInt(j.w, 10) || 0,
        height: parseInt(j.h, 10) || 0,
        title: j.t || '',
        source: j.purl || ''
      });
    }
  } catch (e) {
    if (ventana) ventana.webContents.send('img-progreso', { linea: '· Bing error: ' + (e.message || e) });
  }
  return resultados;
}

/* ============================================================
   v5.1: YANDEX Images como segunda fuente de respaldo. Especialmente
   bueno para fotos de archivo de artistas latinos antiguos.
   ============================================================ */
async function yandexBuscarImagenes(query) {
  const ua = UAS[0];
  /* v5.2: iorient=horizontal fuerza fotos tipo 16:9 */
  const url = 'https://yandex.com/images/search?text=' + encodeURIComponent(query)
            + '&isize=large&iorient=horizontal&nomisspell=1';
  const resultados = [];
  try {
    const r = await fetch(url, {
      headers: {
        'User-Agent': ua,
        'Accept': 'text/html,application/xhtml+xml,*/*;q=0.9',
        'Accept-Language': 'en-US,en;q=0.9,es;q=0.8'
      },
      signal: AbortSignal.timeout(15000),
      redirect: 'follow'
    });
    const html = await r.text();
    /* Yandex serializa los resultados dentro de data-bem='{"serp-item":{...}}'
       o en 'img_href=...' según la ruta. Buscamos ambos patrones. */
    const re1 = /data-bem="(\{[^"]*serp-item[^"]*\})"/g;
    let m;
    while ((m = re1.exec(html)) !== null) {
      const crudo = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
      let j = null;
      try { j = JSON.parse(crudo); } catch (e) { continue; }
      const it = j && j['serp-item'];
      if (!it) continue;
      const original = it.img_href || (it.preview && it.preview[0] && it.preview[0].url);
      if (!original) continue;
      resultados.push({
        image: original,
        thumbnail: (it.thumb && it.thumb.url) || '',
        width: (it.preview && it.preview[0] && it.preview[0].w) || parseInt(it.w, 10) || 0,
        height: (it.preview && it.preview[0] && it.preview[0].h) || parseInt(it.h, 10) || 0,
        title: it.snippet && it.snippet.title ? it.snippet.title : '',
        source: it.snippet && it.snippet.url ? it.snippet.url : ''
      });
    }
  } catch (e) {
    if (ventana) ventana.webContents.send('img-progreso', { linea: '· Yandex error: ' + (e.message || e) });
  }
  return resultados;
}

/* ============================================================
   v5.2: GOOGLE Images como fuente adicional, especializada en 16:9.
   El filtro tbs=iar:w fuerza aspect ratio "wide" (horizontal 16:9-ish)
   y isz:l tamaño "large", que es exactamente lo que Diego valora.
   Google tiene anti-bot agresivo (CAPTCHA/429 por ráfagas); por eso
   corre con timeout corto y, si falla, los otros respaldos cubren.
   Parser: busca en el HTML tuplas [ "URL", width, height ] que Google
   embebe en los datos iniciales de la página de imágenes.
   ============================================================ */
/* ============================================================
   v9.9: GOOGLE via BrowserWindow oculto (Chromium real embebido en
   Electron). Google ya no distingue este cliente de un usuario con
   Chrome real porque ES Chrome real: ejecuta JS, maneja cookies,
   tiene canvas fingerprint, tiene todas las APIs del browser. El
   anti-bot de Google basado en fingerprint no dispara.
   ============================================================ */
/* ============================================================
   v10.2 Google Images — enfrenta el udm=2 React SPA:
   - Precalienta sesión con una visita a google.com (cookies NID/CONSENT reales)
   - Intercepta TODAS las imágenes HTTP(S) cargadas por la página via webRequest
     => la propia página SPA carga sus thumbs vía XHR; aunque la DOM esté casi
        vacía al momento de extraer, los *requests* ya ocurrieron y los capturamos
   - Carga el buscador con TRES variantes de URL en serie si hace falta
   - Ventana visible OFF-screen (más fiable que show:false puro)
   - Espera 25 s con polling + 20 scrolls agresivos
   - Extracción triple: webRequest, DOM, regex sobre HTML en crudo
   ============================================================ */
async function googleBuscarImagenesHeadless(query) {
  const log = (m) => { if (ventana) ventana.webContents.send('img-progreso', { linea: '· Google HL: ' + m }); };
  const { session: electronSession } = require('electron');
  return new Promise(async (resolve) => {
    let resuelto = false;
    const terminar = (val) => { if (!resuelto) { resuelto = true; resolve(val); } };

    log('v10.21 iniciando headless (fix orden ALTO,ANCHO en regex de Google)...');

    /* Capturador de imágenes de webRequest: todas las que carga la ventana */
    const imagenesCapturadas = new Map(); // url -> { w, h }
    const PARTITION = 'persist:google-images-v102';
    let partSession;
    try {
      partSession = electronSession.fromPartition(PARTITION);
      /* UA realista para toda la sesión */
      try { partSession.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'); } catch (e) {}

      /* v10.3: interceptamos TODAS las respuestas de imágenes HTTP(S).
         FIX: no filtramos encrypted-tbn*.gstatic.com — ESOS son los
         thumbnails reales de Google Images. Sólo UI pura (www.gstatic). */
      partSession.webRequest.onCompleted({ urls: ['https://*/*', 'http://*/*'] }, (details) => {
        try {
          const u = details.url || '';
          const rt = details.resourceType || '';
          if (rt !== 'image') return;
          if (u.indexOf('www.gstatic.com') >= 0) return;
          if (u.indexOf('googlelogo') >= 0) return;
          if (u.indexOf('google.com/images/branding') >= 0) return;
          if (u.indexOf('google.com/favicon') >= 0) return;
          if (u.indexOf('data:') === 0) return;
          if (/\.(svg|ico)(\?|$)/i.test(u)) return;
          if (imagenesCapturadas.has(u)) return;
          imagenesCapturadas.set(u, { w: 0, h: 0 });
        } catch (e) {}
      });

      /* Headers extra como un Chrome real */
      partSession.webRequest.onBeforeSendHeaders((details, cb) => {
        try {
          const h = details.requestHeaders || {};
          h['Accept-Language'] = 'es-ES,es;q=0.9,en;q=0.6';
          h['Accept'] = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8';
          h['Sec-Ch-Ua'] = '"Chromium";v="130", "Google Chrome";v="130", "Not?A_Brand";v="99"';
          h['Sec-Ch-Ua-Mobile'] = '?0';
          h['Sec-Ch-Ua-Platform'] = '"Windows"';
          h['Upgrade-Insecure-Requests'] = '1';
          cb({ requestHeaders: h });
        } catch (e) { cb({ requestHeaders: details.requestHeaders }); }
      });
    } catch (e) {
      log('warn: no pude configurar partición: ' + (e.message || e));
    }

    let win;
    try {
      win = new BrowserWindow({
        show: false,
        width: 1920,
        height: 3200,
        x: -4000,
        y: -4000,
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: true,
          backgroundThrottling: false,
          partition: PARTITION,
          offscreen: false
        }
      });
      try { win.webContents.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'); } catch (e) {}
      log('BrowserWindow creada OK (partition=' + PARTITION + ')');
    } catch (e) {
      log('no pude crear BrowserWindow: ' + (e.message || e));
      return terminar([]);
    }

    const limpiar = () => { try { if (win && !win.isDestroyed()) win.close(); } catch (e) {} };

    const timeout = setTimeout(() => {
      log('TIMEOUT 180s — cerrando');
      limpiar();
      /* Devolvemos lo que haya capturado webRequest hasta ahora */
      const parcial = Array.from(imagenesCapturadas.entries()).map(([u, m]) => ({ image: u, width: m.w || 0, height: m.h || 0, title: '' }));
      terminar(parcial);
    }, 180000);

    const esperar = (ms) => new Promise(r => setTimeout(r, ms));

    const cargarURL = (url) => new Promise((res) => {
      let done = false;
      const onFin = () => { if (!done) { done = true; res(true); } };
      const onFail = (_e, errCode, errDesc) => { if (!done) { done = true; log('did-fail-load: ' + errCode + ' ' + errDesc); res(false); } };
      win.webContents.once('did-finish-load', onFin);
      win.webContents.once('did-fail-load', onFail);
      try { win.loadURL(url); } catch (e) { if (!done) { done = true; log('loadURL excepción: ' + (e.message || e)); res(false); } }
    });

    const scrollAgresivo = async (pasos) => {
      for (let i = 1; i <= pasos; i++) {
        try { await win.webContents.executeJavaScript('window.scrollBy(0, ' + (800 + i * 50) + '); 1'); } catch (e) {}
        await esperar(500);
      }
      try { await win.webContents.executeJavaScript('window.scrollTo(0, document.body.scrollHeight); 1'); } catch (e) {}
      await esperar(1500);
      try { await win.webContents.executeJavaScript('window.scrollTo(0, 0); 1'); } catch (e) {}
      await esperar(800);
      try { await win.webContents.executeJavaScript('window.scrollTo(0, document.body.scrollHeight); 1'); } catch (e) {}
      await esperar(1500);
    };

    try {
      /* ---- PASO 1: precalentamos sesión (cookies NID/CONSENT reales) ---- */
      log('PASO 1/4 — precalentando google.com para cookies...');
      await cargarURL('https://www.google.com/?hl=es');
      await esperar(1200);

      /* ¿consentimiento? Click en "Aceptar todo" */
      try {
        const r = await win.webContents.executeJavaScript(`
          (function() {
            var btns = document.querySelectorAll('button, [role="button"], input[type="submit"]');
            for (var i = 0; i < btns.length; i++) {
              var t = ((btns[i].innerText || btns[i].value || '') + '').toLowerCase();
              if (/accept all|aceptar todo|acepto|i agree|aceptar/.test(t)) { btns[i].click(); return 'clicked:' + t.slice(0,30); }
            }
            return 'no-button';
          })();
        `);
        log('cookies banner: ' + r);
      } catch (e) {}
      await esperar(1500);

      /* ---- PASO 2: ir a Google Images con udm=2 directo ---- */
      log('PASO 2/4 — cargando búsqueda de imágenes (udm=2)...');
      const q = encodeURIComponent(query);
      /* udm=2 es el endpoint actual de Google Images (reemplaza tbm=isch) */
      const urlImg = 'https://www.google.com/search?q=' + q + '&udm=2&hl=es&safe=off&source=hp';
      log('loadURL: ' + urlImg.slice(0, 110));
      const ok = await cargarURL(urlImg);
      if (!ok) {
        log('fallo primera carga — intento alternativa /images');
        await cargarURL('https://www.google.com/images?q=' + q + '&hl=es&safe=off');
      }
      await esperar(2000);
      log('did-finish-load, URL actual: ' + win.webContents.getURL().slice(0, 120));

      /* ---- PASO 3: espera larga + scrolls repetidos ---- */
      log('PASO 3/4 — esperando SPA (hasta 25 s) + scrolls...');

      /* Polling inicial 10 s */
      for (let t = 0; t < 20; t++) {
        try {
          const n = await win.webContents.executeJavaScript('document.querySelectorAll("img").length');
          if (t % 4 === 0) log('t=' + (t * 500) + 'ms imgs=' + n + ' capturadas=' + imagenesCapturadas.size);
          if (n >= 30) break;
        } catch (e) {}
        await esperar(500);
      }
      await scrollAgresivo(10);
      log('después de scroll 1: imgs capturadas via webRequest=' + imagenesCapturadas.size);

      /* Si todavía poco, scroll adicional */
      if (imagenesCapturadas.size < 15) {
        log('todavía pocas imágenes, scroll adicional...');
        await scrollAgresivo(15);
      }

      await esperar(2000);

      /* ---- PASO 4: diagnóstico + extracción triple ---- */
      let diag;
      try {
        diag = await win.webContents.executeJavaScript(`
          ({
            htmlLen: document.documentElement.outerHTML.length,
            imgs: document.querySelectorAll('img').length,
            imgsHttp: document.querySelectorAll('img[src^="http"]').length,
            imgsData: document.querySelectorAll('img[src^="data:"]').length,
            links: document.querySelectorAll('a[href*="imgurl="]').length,
            title: document.title,
            bodyLen: (document.body && document.body.innerHTML ? document.body.innerHTML.length : 0)
          })
        `);
      } catch (e) { diag = { htmlLen: 0, imgs: 0, imgsHttp: 0, imgsData: 0, links: 0, title: '', bodyLen: 0 }; }
      log('diag final: title="' + (diag.title || '').slice(0, 40) + '" htmlLen=' + diag.htmlLen + ' bodyLen=' + diag.bodyLen + ' imgs=' + diag.imgs + ' imgsHttp=' + diag.imgsHttp + ' imgsData=' + diag.imgsData + ' linksImgurl=' + diag.links);

      /* ============================================================
         v10.3 FIX CRÍTICO: filtro gstatic.com era demasiado agresivo.
         Google aloja TODOS los thumbnails en encrypted-tbn0.gstatic.com
         y encrypted-tbn1.gstatic.com. Solo rechazamos UI pura:
         www.gstatic.com (branding) y googlelogo.
         ============================================================ */
      let dom = [];
      try {
        dom = await win.webContents.executeJavaScript(`
          (function () {
            var arr = [];
            var vistas = {};
            function esUI(u) {
              if (u.indexOf('www.gstatic.com') >= 0) return true;
              if (u.indexOf('googlelogo') >= 0) return true;
              if (u.indexOf('google.com/images/branding') >= 0) return true;
              if (u.indexOf('google.com/favicon') >= 0) return true;
              if (u.indexOf('/_/scs/') >= 0) return true;
              return false;
            }
            function agregar(url, w, h, title) {
              if (!url || url.indexOf('http') !== 0) return;
              if (esUI(url)) return;
              if (vistas[url]) return;
              vistas[url] = true;
              arr.push({ image: url, width: w || 0, height: h || 0, title: title || '' });
            }
            var links = document.querySelectorAll('a[href*="imgurl="]');
            for (var i = 0; i < links.length; i++) {
              var href = links[i].getAttribute('href') || '';
              var m = href.match(/[?&]imgurl=([^&]+)/);
              if (!m) continue;
              var url = decodeURIComponent(m[1]);
              var mw = href.match(/[?&]w=(\\d+)/);
              var mh = href.match(/[?&]h=(\\d+)/);
              agregar(url, mw ? parseInt(mw[1], 10) : 0, mh ? parseInt(mh[1], 10) : 0, '');
            }
            var imgs = document.querySelectorAll('img');
            for (var j = 0; j < imgs.length; j++) {
              var im = imgs[j];
              var src = im.src || im.getAttribute('data-src') || im.getAttribute('data-iurl') || '';
              if (!src || src.indexOf('http') !== 0) continue;
              agregar(src, im.naturalWidth || 0, im.naturalHeight || 0, im.alt || '');
            }
            return arr;
          })();
        `);
      } catch (e) { log('error DOM extract: ' + (e.message || e)); }

      /* ============================================================
         v10.3 FIX regex: Google embebe los metadatos de las imágenes
         como arrays ["URL",width,height] en el JS inline. Capturamos
         ESO con dimensiones reales, no sólo URLs sueltas sin tamaño
         que no pasan el clasificador de aspecto.
         ============================================================ */
      let regexHit = [];
      try {
        const html = await win.webContents.executeJavaScript('document.documentElement.outerHTML');
        if (html && typeof html === 'string') {
          const vistos = {};
          function esUIRe(u) {
            if (u.indexOf('www.gstatic.com') >= 0) return true;
            if (u.indexOf('googlelogo') >= 0) return true;
            if (u.indexOf('google.com/images/branding') >= 0) return true;
            if (u.indexOf('/_/scs/') >= 0) return true;
            return false;
          }
          /* 1) PATRÓN CON DIMENSIONES — formato interno de Google Images:
                ["https://sitio.com/foto.jpg", HEIGHT, WIDTH]
             BUG CORREGIDO EN v10.9: Google guarda [URL, ALTO, ANCHO], NO
             [URL, ANCHO, ALTO]. Confirmado leyendo recolector.js de la
             extensión v1.9.1: "alto: +m[2], ancho: +m[3]". Esto explicaba
             por qué todas las horizontales se clasificaban como verticales
             (ratio invertido): 1920x1080 se leía como 1080x1920 → 9:16. */
          const reDim = /\["(https?:\/\/[^"\s]+?\.(?:jpg|jpeg|png|webp|gif)[^"]*)",(\d{2,5}),(\d{2,5})\]/gi;
          let m;
          while ((m = reDim.exec(html)) !== null) {
            let u = m[1];
            try { u = decodeURIComponent(u.replace(/\\u003d/g, '=').replace(/\\u0026/g, '&')); } catch (e) {}
            if (!u || u.indexOf('http') !== 0) continue;
            if (esUIRe(u)) continue;
            if (/\.(svg|ico)(\?|$)/i.test(u)) continue;
            if (vistos[u]) continue;
            vistos[u] = true;
            /* m[2] = HEIGHT (alto), m[3] = WIDTH (ancho) — ORDEN DE GOOGLE */
            regexHit.push({ image: u, width: parseInt(m[3], 10), height: parseInt(m[2], 10), title: '' });
          }
          /* 2) Patrones de URL suelta como respaldo */
          const otros = [
            /"(https?:\/\/[^"]+?\.(?:jpg|jpeg|png|webp|gif)(?:\?[^"]*)?)"/gi,
            /\\u003d(https?:\/\/[^\\]+?\.(?:jpg|jpeg|png|webp))/gi,
            /imgurl=([^&"]+)/gi
          ];
          for (const re of otros) {
            let m2;
            while ((m2 = re.exec(html)) !== null) {
              let u = m2[1];
              try { u = decodeURIComponent(u); } catch (e) {}
              if (!u || u.indexOf('http') !== 0) continue;
              if (esUIRe(u)) continue;
              if (/\.(svg|ico)(\?|$)/i.test(u)) continue;
              if (vistos[u]) continue;
              vistos[u] = true;
              regexHit.push({ image: u, width: 0, height: 0, title: '' });
            }
          }
        }
      } catch (e) { log('error regex: ' + (e.message || e)); }

      /* Capturadas por webRequest */
      const webReq = Array.from(imagenesCapturadas.entries()).map(([u, m]) => ({ image: u, width: m.w || 0, height: m.h || 0, title: '' }));

      log('fuentes — DOM=' + dom.length + ' regex=' + regexHit.length + ' webRequest=' + webReq.length);

      /* Fusionar las tres fuentes, de-duplicando.
         v10.3: ORDEN NUEVO. El regex captura ["URL",W,H] del JSON interno
         de Google — ésas son URLs FULL RESOLUTION con dimensiones reales,
         mucho más valiosas que los thumbnails de encrypted-tbn que la DOM
         expone. */
      const vistoFinal = {};
      const merged = [];
      const pushTodos = (arr) => {
        for (const x of arr) {
          if (!x || !x.image) continue;
          if (vistoFinal[x.image]) continue;
          vistoFinal[x.image] = true;
          merged.push(x);
        }
      };
      /* Prioridad: regex-con-dimensiones (full res) > DOM (thumbs con naturalWidth) > webRequest */
      const regexConDim = regexHit.filter(x => x.width > 0 && x.height > 0);
      const regexSinDim = regexHit.filter(x => !(x.width > 0 && x.height > 0));
      pushTodos(regexConDim);
      pushTodos(dom);
      pushTodos(regexSinDim);
      pushTodos(webReq);
      log('merge — regexConDim=' + regexConDim.length + ' dom=' + dom.length + ' regexSinDim=' + regexSinDim.length + ' webReq=' + webReq.length + ' TOTAL=' + merged.length);

      clearTimeout(timeout);
      limpiar();
      log('EXTRAÍDOS ' + merged.length + ' candidatos finales (combinados)');
      terminar(merged);
    } catch (e) {
      clearTimeout(timeout);
      limpiar();
      log('error general: ' + (e.message || e));
      const parcial = Array.from(imagenesCapturadas.entries()).map(([u, m]) => ({ image: u, width: m.w || 0, height: m.h || 0, title: '' }));
      terminar(parcial);
    }
  });
}

async function googleBuscarImagenes(query) {
  if (ventana) ventana.webContents.send('img-progreso', { linea: '>>> Google v10.21: FIX orden dimensiones (Google guarda [URL,ALTO,ANCHO] no [URL,ANCHO,ALTO])' });
  try {
    const r = await googleBuscarImagenesHeadless(query);
    if (r && r.length) return r;
    if (ventana) ventana.webContents.send('img-progreso', { linea: '· Google headless retornó 0 — revisa logs arriba.' });
  } catch (e) {
    if (ventana) ventana.webContents.send('img-progreso', { linea: '· Google (headless) excepción: ' + (e.message || e) });
  }
  return [];
}

async function googleBuscarImagenesClasico(query) {
  /* v9.4: Google con TODAS las estrategias para romper anti-bot.
     - 5 User-Agents distintos rotativos (Chrome Windows, Mac, Firefox, mobile Android, iPad)
     - Cookies completas de navegador real (CONSENT, SOCS, NID, 1P_JAR, SIDCC)
     - 4 variantes de dominio (.com, .es, .com.mx, .us) para esquivar bloqueos regionales
     - 3 endpoints distintos (isch clásico, isch con udm, _images)
     - Headers sec-fetch-* completos como navegador real
     - 4 patrones de regex para captar formatos nuevos y viejos
     - Reintentos: si una combinación falla, prueba la siguiente */
  /* v9.4: 5 User-Agents de navegadores reales — rotamos entre intentos */
  const UAS_GOOGLE = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:131.0) Gecko/20100101 Firefox/131.0',
    'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36',
    'Mozilla/5.0 (iPad; CPU OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1'
  ];
  /* Cookies de navegador real preaceptando TODO (consentimiento UE, política de datos) */
  const COOKIE_GOOGLE = [
    'CONSENT=YES+cb.20210328-17-p0.en+FX+678',
    'SOCS=CAISHAgCEhJnd3NfMjAyNDA5MjktMF9SQzEaAmVuIAEaBgiA_6-3Bg',
    'NID=517=' + Math.random().toString(36).slice(2, 14) + Math.random().toString(36).slice(2, 14),
    '1P_JAR=' + new Date().toISOString().slice(0, 10),
    'ANID=OPT_OUT',
    'DV=' + Math.random().toString(36).slice(2, 10)
  ].join('; ');

  async function pedir(url, ua, referer) {
    try {
      return await fetch(url, {
        headers: {
          'User-Agent': ua,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
          'Accept-Language': 'es-ES,es;q=0.9,en-US;q=0.8,en;q=0.7',
          'Accept-Encoding': 'gzip, deflate, br',
          'Cache-Control': 'no-cache',
          'Pragma': 'no-cache',
          'Cookie': COOKIE_GOOGLE,
          'Referer': referer || 'https://www.google.com/',
          'Upgrade-Insecure-Requests': '1',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'same-origin',
          'Sec-Fetch-User': '?1',
          'Sec-Ch-Ua': '"Chromium";v="130", "Google Chrome";v="130", "Not?A_Brand";v="99"',
          'Sec-Ch-Ua-Mobile': ua.indexOf('Mobile') >= 0 ? '?1' : '?0',
          'Sec-Ch-Ua-Platform': ua.indexOf('Windows') >= 0 ? '"Windows"' : ua.indexOf('Mac') >= 0 ? '"macOS"' : '"Android"'
        },
        signal: AbortSignal.timeout(15000),
        redirect: 'follow'
      });
    } catch (e) { return { ok: false, _err: e }; }
  }

  const resultados = [];
  const vistas = new Set();

  function parsearHtml(html, etiqueta) {
    if (/consent\.google\.com|CookieConsent|cookiechoices/i.test(html) && !/data-ou=|"ou":|\[\s*"https?:/.test(html)) {
      if (ventana) ventana.webContents.send('img-progreso', { linea: '· Google (' + etiqueta + '): aún muestra consentimiento' });
      return 0;
    }
    if (/sorry\/index|CaptchaRedirect|unusual traffic|automated queries/i.test(html)) {
      if (ventana) ventana.webContents.send('img-progreso', { linea: '· Google (' + etiqueta + '): CAPTCHA (anti-bot)' });
      return 0;
    }
    let encontradas = 0;
    /* --- Patrón 1 (clásico): ["URL", HEIGHT, WIDTH] ---
       v10.9: ORDEN CORREGIDO. Google guarda altura antes que ancho:
       ["URL", alto, ancho]. Confirmado en recolector.js de la extensión. */
    const re1 = /\["(https?:\/\/[^"]+?\.(?:jpg|jpeg|png|webp|gif)(?:\?[^"]*)?)",(\d+),(\d+)/g;
    let m;
    while ((m = re1.exec(html)) !== null) {
      const img = m[1];
      /* m[2] = HEIGHT, m[3] = WIDTH */
      const h = parseInt(m[2], 10) || 0;
      const w = parseInt(m[3], 10) || 0;
      if (w < 300 || h < 200) continue;
      if (/gstatic\.com|googleusercontent\.com\/.*=w\d+/.test(img)) continue;
      if (vistas.has(img)) continue;
      vistas.add(img);
      resultados.push({ image: img, thumbnail: '', width: w, height: h, title: '', source: '' });
      encontradas++;
    }
    /* --- Patrón 2: "ou":"URL" ... "ow":N ... "oh":N --- */
    const re2 = /(?:data-ou=|"ou":)\s*"(https?:\/\/[^"]+?)"/g;
    while ((m = re2.exec(html)) !== null) {
      let img = m[1].replace(/\\u003d/g, '=').replace(/\\\//g, '/').replace(/\\u0026/g, '&');
      if (!/\.(?:jpg|jpeg|png|webp|gif)(?:$|\?)/i.test(img)) continue;
      if (/gstatic\.com|googleusercontent\.com\/.*=w\d+/.test(img)) continue;
      if (vistas.has(img)) continue;
      const tramo = html.slice(m.index, m.index + 500);
      const mw = /"ow":(\d+)/.exec(tramo);
      const mh = /"oh":(\d+)/.exec(tramo);
      const w = mw ? parseInt(mw[1], 10) : 0;
      const h = mh ? parseInt(mh[1], 10) : 0;
      if (w && h && (w < 300 || h < 200)) continue;
      vistas.add(img);
      resultados.push({ image: img, thumbnail: '', width: w, height: h, title: '', source: '' });
      encontradas++;
    }
    /* --- Patrón 3: imgurl=URL en links (vista móvil / clásica) --- */
    const re3 = /[?&]imgurl=(https?[^&"]+)/g;
    while ((m = re3.exec(html)) !== null) {
      const img = decodeURIComponent(m[1]);
      if (!/\.(?:jpg|jpeg|png|webp|gif)(?:$|\?)/i.test(img)) continue;
      if (/gstatic\.com|googleusercontent\.com\/.*=w\d+/.test(img)) continue;
      if (vistas.has(img)) continue;
      vistas.add(img);
      resultados.push({ image: img, thumbnail: '', width: 0, height: 0, title: '', source: '' });
      encontradas++;
    }
    /* --- Patrón 4: href con /imgres?imgurl= (resultados estáticos vista alternativa) --- */
    const re4 = /\/imgres\?imgurl=(https?[^&"]+)/g;
    while ((m = re4.exec(html)) !== null) {
      const img = decodeURIComponent(m[1]);
      if (!/\.(?:jpg|jpeg|png|webp|gif)(?:$|\?)/i.test(img)) continue;
      if (vistas.has(img)) continue;
      vistas.add(img);
      resultados.push({ image: img, thumbnail: '', width: 0, height: 0, title: '', source: '' });
      encontradas++;
    }
    if (ventana) ventana.webContents.send('img-progreso', { linea: '· Google (' + etiqueta + '): HTML ' + html.length + ' bytes · +' + encontradas + ' candidatos' });
    return encontradas;
  }

  /* 4 dominios × 3 endpoints × rotación de UAs: 12+ intentos hasta que uno rompa el bloqueo */
  const dominios = ['www.google.com', 'www.google.es', 'www.google.com.mx', 'www.google.com.ar'];
  const endpoints = [
    (dom, q) => 'https://' + dom + '/search?q=' + encodeURIComponent(q) + '&tbm=isch&tbs=' + encodeURIComponent('iar:w,isz:l') + '&hl=es&safe=off&gws_rd=cr&pws=0',
    (dom, q) => 'https://' + dom + '/search?q=' + encodeURIComponent(q) + '&udm=2&tbs=' + encodeURIComponent('iar:w,isz:l') + '&hl=es',   /* udm=2 es el nuevo endpoint de imágenes */
    (dom, q) => 'https://' + dom + '/search?q=' + encodeURIComponent(q) + '&tbm=isch&hl=es&safe=off&nfpr=1'    /* sin filtro de aspect, por si tbs=iar:w falla */
  ];

  let intento = 0;
  for (const dom of dominios) {
    for (const mkUrl of endpoints) {
      intento++;
      const ua = UAS_GOOGLE[(intento - 1) % UAS_GOOGLE.length];
      const url = mkUrl(dom, query);
      const etiqueta = dom.replace('www.google.', '') + '#' + intento;
      try {
        const r = await pedir(url, ua, 'https://' + dom + '/');
        if (!r || !r.ok) {
          if (ventana) ventana.webContents.send('img-progreso', { linea: '· Google (' + etiqueta + '): HTTP ' + (r && r.status ? r.status : 'ERR') });
          continue;
        }
        const html = await r.text();
        parsearHtml(html, etiqueta);
      } catch (e) {
        if (ventana) ventana.webContents.send('img-progreso', { linea: '· Google (' + etiqueta + '): ' + ((e && e.message) || e) });
      }
      /* Si ya tenemos suficientes (>= 20), paramos de machacar a Google */
      if (resultados.length >= 20) {
        if (ventana) ventana.webContents.send('img-progreso', { linea: '· Google: ' + resultados.length + ' candidatos ya, suficiente' });
        return resultados;
      }
    }
  }

  if (ventana) ventana.webContents.send('img-progreso', { linea: '· Google: total final ' + resultados.length + ' candidatos tras ' + intento + ' intentos' });
  return resultados;
}

/* ============================================================
   v9.1: YAHOO IMAGES como 5ª fuente. Diego pidió añadirla
   porque notó que para artistas populares (Miguel Aceves Mejía
   p.ej.) a veces las otras 4 se quedan cortas o devuelven
   fotos con texto. Yahoo tiene buen archivo de fotos antiguas
   de artistas de la época dorada.
   Parser: Yahoo embebe los resultados en el HTML con atributos
   data-* en cada <li class="ld"> (ou=URL original, iurl=URL,
   data=JSON con dimensiones/título).
   ============================================================ */
/* ============================================================
   v9.7: QWANT IMAGES - buscador europeo que indexa similar a Google
   pero sin anti-bot agresivo. Tiene API JSON pública, no requiere
   API key, solo UA de navegador. MUY útil para fotos de artistas
   antiguos (Golden Age mexicana, etc.).
   ============================================================ */
async function qwantBuscarImagenes(query) {
  const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
  const url = 'https://api.qwant.com/v3/search/images?count=50&locale=es_ES&q=' + encodeURIComponent(query) + '&safesearch=0';
  const resultados = [];
  try {
    const r = await fetch(url, {
      headers: {
        'User-Agent': ua,
        'Accept': 'application/json, text/plain, */*',
        'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
        'Referer': 'https://www.qwant.com/',
        'Origin': 'https://www.qwant.com'
      },
      signal: AbortSignal.timeout(12000)
    });
    if (!r.ok) {
      if (ventana) ventana.webContents.send('img-progreso', { linea: '· Qwant: HTTP ' + r.status + ' (saltado)' });
      return [];
    }
    const j = await r.json();
    const items = (j && j.data && j.data.result && j.data.result.items) || [];
    for (const it of items) {
      const img = it.media || it.media_fullsize || it.url;
      if (!img || !/^https?:\/\//.test(img)) continue;
      const w = parseInt(it.width, 10) || 0;
      const h = parseInt(it.height, 10) || 0;
      if (w && h && (w < 300 || h < 200)) continue;
      resultados.push({
        image: img, thumbnail: it.thumbnail || '',
        width: w, height: h,
        title: it.title || '', source: it.url || ''
      });
    }
    if (ventana) ventana.webContents.send('img-progreso', { linea: '· Qwant: ' + resultados.length + ' candidatos crudos' });
  } catch (e) {
    if (ventana) ventana.webContents.send('img-progreso', { linea: '· Qwant error: ' + (e.message || e) });
  }
  return resultados;
}

async function yahooBuscarImagenes(query) {
  const ua = UAS[0];
  /* imgsz=wallpaper = tamaño grande; imgty=photo = solo fotos reales */
  const url = 'https://images.search.yahoo.com/search/images?p=' + encodeURIComponent(query)
            + '&imgsz=wallpaper&imgty=photo&imgc=color';
  const resultados = [];
  try {
    const r = await fetch(url, {
      headers: {
        'User-Agent': ua,
        'Accept': 'text/html,application/xhtml+xml,*/*;q=0.9',
        'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8'
      },
      signal: AbortSignal.timeout(15000),
      redirect: 'follow'
    });
    if (!r.ok) {
      if (ventana) ventana.webContents.send('img-progreso', { linea: '· Yahoo: HTTP ' + r.status + ' (saltado)' });
      return [];
    }
    const html = await r.text();
    /* Patrón 1: Yahoo pone cada resultado en <li class="ld" ... data="..."> con JSON de la imagen.
       Patrón 2: en el JS inicial embebe objetos con "iurl":"https://..." y "s":"WIDTHxHEIGHT".
       Combinamos ambos para no perder resultados cuando cambian la estructura. */
    const vistas = new Set();
    /* --- Patrón 1: atributo data="{..."iurl":"...","s":"NxN"...}" --- */
    const re1 = /data="(\{[^"]*iurl[^"]*\})"/g;
    let m;
    while ((m = re1.exec(html)) !== null) {
      const crudo = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
      let j = null;
      try { j = JSON.parse(crudo); } catch (e) { continue; }
      const img = j.iurl || j.ou || j.href;
      if (!img || vistas.has(img)) continue;
      vistas.add(img);
      /* dimensiones vienen como "s":"800x450" o w/h */
      let w = parseInt(j.w, 10) || 0, h = parseInt(j.h, 10) || 0;
      if (!w || !h) {
        const sm = /^(\d+)x(\d+)$/.exec(j.s || '');
        if (sm) { w = parseInt(sm[1], 10); h = parseInt(sm[2], 10); }
      }
      resultados.push({
        image: img, thumbnail: j.turl || '',
        width: w, height: h,
        title: j.alt || j.t || '', source: j.rurl || ''
      });
    }
    /* --- Patrón 2: regex global sobre "iurl":"URL","w":N,"h":N --- */
    const re2 = /"iurl":"(https?:\/\/[^"]+?)"/g;
    while ((m = re2.exec(html)) !== null) {
      let img = m[1].replace(/\\\//g, '/').replace(/\\u002F/g, '/');
      if (vistas.has(img)) continue;
      /* intentamos capturar w y h cercanos en el mismo objeto */
      const tramo = html.slice(m.index, m.index + 600);
      const mw = /"w":(\d+)/.exec(tramo);
      const mh = /"h":(\d+)/.exec(tramo);
      const mt = /"t":"([^"]{0,120})"/.exec(tramo);
      const w = mw ? parseInt(mw[1], 10) : 0;
      const h = mh ? parseInt(mh[1], 10) : 0;
      if (w && h && (w < 300 || h < 200)) continue;
      vistas.add(img);
      resultados.push({
        image: img, thumbnail: '',
        width: w, height: h,
        title: mt ? mt[1] : '', source: ''
      });
    }
    if (ventana) ventana.webContents.send('img-progreso', { linea: '· Yahoo: ' + resultados.length + ' candidatos crudos' });
  } catch (e) {
    if (ventana) ventana.webContents.send('img-progreso', { linea: '· Yahoo error: ' + (e.message || e) });
  }
  return resultados;
}

/* ============================================================
   v5.9: AGOTAR las 4 fuentes buscando 16:9, SIEMPRE. Diego pide
   "mejor si todo es 16:9, lo demás es complementario a falta de
   16:9". Por eso ya no paramos en cantidad*2 ni saltamos fuentes:
   recorremos las 4 enteras en orden (DDG → Google → Bing → Yandex
   → Yahoo en v9.1) para extraer todos los 16:9 posibles. El
   priorizador por bloques luego baja 16:9 puros hasta agotarlos
   y recién completa con 4:3, cuadrado y vertical si faltan.
   ============================================================ */
function es169(r) {
  if (!r || !r.width || !r.height) return false;
  const ratio = r.width / r.height;
  /* v10.8: ampliado 1.5-1.95 → 1.5-2.1 igual que clase 0 de clasificarAspecto. */
  return ratio >= 1.5 && ratio <= 2.1;
}
async function buscarEnTodasLasFuentes(query, deseadas) {
  let total = [];
  function cuenta169(arr) { return arr.filter(es169).length; }

  /* v10.0: SOLO Google. Diego pidió quitar todas las demás fuentes y poner
     todas las herramientas para que Google funcione a muerte. */
  const fuentes = [
    { nombre: 'Google', llamar: () => googleBuscarImagenes(query) }
  ];

  const crudosPorFuente = { Google: 0 };

  for (const f of fuentes) {
    const antes = cuenta169(total);
    try {
      const r = await f.llamar();
      const rConFuente = (r || []).map(x => Object.assign({}, x, { _fuente: f.nombre }));
      total = total.concat(rConFuente);
      crudosPorFuente[f.nombre] = (r || []).length;
      const nuevos169 = cuenta169(total) - antes;
      if (ventana) ventana.webContents.send('img-progreso', { linea: f.nombre + ': ' + (r || []).length + ' total  ·  +' + nuevos169 + ' nuevos 16:9  (acum 16:9: ' + cuenta169(total) + ')' });
    } catch (e) {
      if (ventana) ventana.webContents.send('img-progreso', { linea: '· ' + f.nombre + ' fallo: ' + ((e && e.message) || e) });
    }
  }
  const final169 = cuenta169(total);
  if (ventana) ventana.webContents.send('img-progreso', { linea: '· 16:9 totales reunidas de las 5 fuentes: ' + final169 + '. Si no bastan para la cuota pedida, se completará con 4:3 → cuadrado → vertical.' });

  const vistas = new Set();
  const dedup = [];
  for (const r of total) {
    if (!r || !r.image) continue;
    if (vistas.has(r.image)) continue;
    vistas.add(r.image);
    dedup.push(r);
  }
  if (!dedup.length) throw new Error('ninguna fuente devolvió imágenes');
  /* v9.6: adjuntamos los conteos crudos en el array para que el handler
     principal los lea sin cambiar el shape. Guardamos como propiedad. */
  dedup._crudosPorFuente = crudosPorFuente;
  return dedup;
}

async function ddgBuscarImagenes(query, deseadas) {
  /* v4.9: PAGINA los resultados. Antes solo pedíamos la página 1 (~100 resultados
     crudos) y después del filtro quedaban 30-40 candidatos; si varios eran
     duplicados o fallaban al bajar, no se llegaba a la cuota. Ahora pedimos
     hasta 6 páginas usando el campo `next` que devuelve DDG en la respuesta JSON.
     Paramos antes si ya hay candidatos de sobra (10x la cuota pedida). */
  const MAX_PAGINAS = 6;
  const OBJETIVO = Math.max(200, (deseadas || 30) * 10);
  const cookieJar = [];
  let lastErr = null;
  for (const ua of UAS) {
    for (const host of DDG_HOSTS) {
      try {
        if (ventana) ventana.webContents.send('img-progreso', { linea: '· intento: ' + host.replace(/^https?:\/\//, '') + ' con UA ' + (ua.includes('Firefox') ? 'Firefox' : ua.includes('Macintosh') ? 'Safari' : 'Chrome') });
        const vqd = await ddgObtenerVqd(query, host, cookieJar, ua);
        if (!vqd) { lastErr = new Error('sin vqd desde ' + host); continue; }
        let acumulados = [];
        /* v5.7: añadido layout:Wide al parámetro f para forzar aspecto horizontal (16:9ish).
           Si DDG no soporta ese filtro, devuelve los mismos resultados que antes.
           Formato de f: ",,type_images,layout_images,color_images,license_images". */
        let siguiente = '/i.js?l=us-en&o=json&q=' + encodeURIComponent(query) + '&vqd=' + encodeURIComponent(vqd) + '&f=%2C%2Csize%3ALarge%2Clayout%3AWide%2C%2C&p=1';
        for (let pag = 0; pag < MAX_PAGINAS && siguiente; pag++) {
          const url = /^https?:\/\//.test(siguiente) ? siguiente : (host + (siguiente.startsWith('/') ? siguiente : '/' + siguiente));
          const r = await fetch(url, {
            headers: {
              'User-Agent': ua,
              'Referer': host + '/',
              'Accept': 'application/json, text/javascript, */*; q=0.01',
              'Accept-Language': 'en-US,en;q=0.9,es;q=0.8',
              'X-Requested-With': 'XMLHttpRequest',
              'Cookie': cookieJar.join('; ')
            },
            redirect: 'follow'
          });
          const txt = await r.text();
          let j = null;
          try { j = JSON.parse(txt); } catch (e) {}
          if (!(j && Array.isArray(j.results) && j.results.length)) {
            if (pag === 0) {
              lastErr = new Error('respuesta vacía (HTTP ' + r.status + ', ' + txt.slice(0, 80).replace(/\s+/g, ' ') + '…)');
            }
            break;
          }
          acumulados = acumulados.concat(j.results);
          if (ventana) ventana.webContents.send('img-progreso', { linea: '· página ' + (pag + 1) + ': +' + j.results.length + ' (acum ' + acumulados.length + ')' });
          if (acumulados.length >= OBJETIVO) break;
          siguiente = j.next ? j.next : null;
          /* micro-pausa para no reventar DDG en ráfaga */
          if (siguiente) await new Promise(res => setTimeout(res, 350 + Math.random() * 350));
        }
        if (acumulados.length) return acumulados;
      } catch (e) { lastErr = e; }
    }
  }
  throw lastErr || new Error('DuckDuckGo no respondió como se esperaba');
}
function clasificarAspecto(w, h) {
  /* v10.8: bandas ULTRA ampliadas para capturar horizontales.
     Vicente Fernández 1920×964 (ratio 1.99) se escapaba del 1.5-1.95 original.
     Diego: todo lo horizontal debe priorizarse antes que cuadrado o vertical.
     Clases 0-4 como siempre (no cambio la numeración, sólo las bandas). */
  if (!w || !h) return 4;
  const r = w / h;
  if (r >= 1.5 && r <= 2.1)  return 0;    // 16:9 CORE: incluye 1.99, 2.0, 2.1
  if (r >= 1.25 && r < 1.5)  return 1;    // horizontal "casi 16:9" (4:3, 3:2, 7:5)
  if (r > 2.1 && r <= 2.5)   return 1;    // horizontal panorámico ligero
  if (r >= 0.85 && r < 1.25) return 2;    // cuadrado
  if (r >= 0.5 && r < 0.85)  return 3;    // 9:16 vertical
  return 4;                                // extremos (banner >2.5, torre <0.5)
}
/* palabras típicas en títulos de pósters, listas de canciones, portadas,
   recopilatorios, carátulas, artículos periodísticos — todas suelen traer
   mucho texto incrustado en la imagen */
const PALABRAS_POSTER = [
  /* listas de canciones y recopilatorios */
  'top', 'exitos', 'exitazos', 'éxitos', 'grandes', 'mejores', 'canciones', 'cancion',
  'canción', 'songs', 'song', 'lyrics', 'letra', 'letras', 'ideas de', 'playlist', 'playlists',
  'mix', 'album', 'álbum', 'disco', 'poster', 'cover', 'portada',
  'rancheras', 'baladas', 'temas', 'vol.', 'vol ', 'vol:', 'volumen',
  'grandes exitos', 'grandes éxitos', 'sus mejores', 'sus 10', 'sus 15', 'sus 20',
  'sus 25', 'sus 30', 'sus 40', 'sus 50', 'colección', 'coleccion',
  'kbps', 'mp3', 'descargar', 'download',
  /* v4.2: plataformas de streaming (traen la carátula del álbum con texto) */
  'amazon music', 'apple music', 'spotify', 'deezer', 'youtube music', 'tidal',
  'remastered', 'remaster', 'remasterizado', 'remasterizada',
  /* v4.2: fondos de pantalla y collages (traen letras artísticas y recortes múltiples) */
  'lockscreen', 'lockscreens', 'fondo de pantalla', 'fondos de pantalla',
  'wallpaper', 'wallpapers', 'collage', 'collages',
  /* editoriales / artículos / reportajes */
  'noticias', 'biografia', 'biografía', 'transformó', 'transformo', 'historia de',
  'quien es', 'quién es', 'revolucionario', 'revolucion', 'revolución',
  'época de oro', 'epoca de oro', 'cine mexicano', 'edad de oro',
  /* eventos y carteles */
  'concierto', 'homenaje', 'aniversario', 'invita', 'museo', 'castillo',
  'entrada libre', 'cupo', 'informes', 'invitacion', 'invitación',
  'presenta', 'presentación', 'presentacion', 'auditorio', 'teatro',
  'palenque', 'gira', 'tour', 'en vivo desde',
  /* vocablos extra que suelen ir en imágenes de pie-de-foto */
  'legado', 'leyenda del', 'icono del', 'ícono del', 'rey del',
  'así murió', 'así fue', 'muere ', 'muerte de', 'fallece', 'falleció',
  'esposa de', 'hijos de', 'frases de',
  /* v6.2: patrones típicos de THUMBNAILS DE YOUTUBE sobre celebridades,
     todos vistos en la carpeta real de Lilia Prado de Diego */
  'que fue de', 'qué fue de', 'quien es ella', 'quién es ella',
  'por que', 'por qué', 'por qué rechazó', 'por qué murió',
  'así vivió', 'asi vivio', 'así termino', 'así terminó', 'así paso', 'así pasó',
  'día en que', 'momento en que', 'razón por la que', 'razon por la que',
  'abortó', 'aborto', 'traición', 'traicionó', 'traiciono',
  'quiso matar', 'mató a', 'mato a', 'amenazó', 'amenazo',
  'imágenes inéditas', 'imagenes ineditas', 'imágenes nunca vistas', 'fotos nunca vistas',
  'rechazó', 'rechazo a',
  'última foto', 'ultimas fotos', 'últimas fotos', 'ultima foto',
  'episodio', 'capítulo ', 'capitulo ', 'parte 1', 'parte 2', 'parte 3',
  'youtube',   // "- YouTube" en el título es señal segura de thumbnail
  'historia de', 'historia:', 'biografía:', 'biografia:',
  'trivia', 'quizz', 'quizzclub',
  'reproducción / internet', 'reproduccion / internet',
  'secretos de', 'secreto de',
  'lo que no sabías', 'lo que no sabias', 'lo que nunca se dijo',
  'confesó', 'confeso', 'reveló', 'revelo',
  'más atrevida', 'mas atrevida', 'más bonita', 'mas bonita',
  'presenta:', 'alejandro zuñiga', 'alejandro zuniga',
  'historia -'
];
function tituloParecePoster(titulo) {
  if (!titulo) return false;
  const t = String(titulo).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  for (const w of PALABRAS_POSTER) {
    const wn = w.normalize('NFD').replace(/[̀-ͯ]/g, '');
    if (t.includes(wn)) return true;
  }
  /* patrón numérico tipo "20 ...", "100 mejores", "los 10 ..." */
  if (/\b(los\s+)?(10|15|20|25|30|40|50|100)\b.*(mejor|exito|cancion|song|idea|tema|grand|famos)/i.test(t)) return true;
  /* mucho ruido de signos típicos de portadas: "|  :  -" seguidos de palabra corta */
  if ((t.match(/[|·:\-]/g) || []).length >= 3) return true;
  return false;
}
function priorizarImagenes(resultados, cantidad) {
  /* v5.4: PRIORIDAD DRÁSTICA POR BLOQUES DE ASPECTO.
     Antes mezclaba todo ordenando por (clase, área) en una sola lista, pero
     se colaban verticales en medio porque las "flojas" (que incluyen todas
     las clases) iban al final igual que las estrictas de clase 3.
     Ahora: bloques estrictos primero por clase 0→4; bloques flojos después
     en el mismo orden. Dentro de cada bloque, área grande primero.
     Nunca entra una vertical si queda una 16:9 estricta por bajar. */
  const minPx = 500;
  const grandes = resultados.filter(r => (r.width || 0) >= minPx && (r.height || 0) >= minPx);
  grandes.forEach(r => {
    r._clase = clasificarAspecto(r.width, r.height);
    r._area = (r.width || 0) * (r.height || 0);
    r._poster = tituloParecePoster(r.title);
  });
  /* bloques[flojo?][clase] */
  const bloques = { e: {}, f: {} };
  for (const r of grandes) {
    const bucket = r._poster ? bloques.f : bloques.e;
    (bucket[r._clase] = bucket[r._clase] || []).push(r);
  }
  function porArea(a) { a.sort((x, y) => y._area - x._area); return a; }
  const clases = [0, 1, 2, 3, 4];   // 16:9 → 4:3 → cuadrado → 9:16 → otros
  let out = [];
  const estrictasPorClase = {};
  for (const c of clases) {
    const arr = bloques.e[c] || [];
    porArea(arr);
    estrictasPorClase[c] = arr.length;
    out = out.concat(arr);
  }
  const estrictas = out.length;
  for (const c of clases) {
    const arr = bloques.f[c] || [];
    porArea(arr);
    out = out.concat(arr);
  }
  if (ventana) ventana.webContents.send('img-progreso', { linea:
    'Prioridad: 16:9=' + (estrictasPorClase[0] || 0)
    + '  ·  horizontal=' + (estrictasPorClase[1] || 0)
    + '  ·  cuadrado=' + (estrictasPorClase[2] || 0)
    + '  ·  9:16=' + (estrictasPorClase[3] || 0)
    + '  ·  otros=' + (estrictasPorClase[4] || 0)
    + '  (+ ' + (out.length - estrictas) + ' flojas al final)' });
  return out;
}

/* v5.4: NORMALIZA una URL de imagen para detectar la MISMA foto a
   distintos tamaños. Quita query string + sufijos tipo "-800x600",
   prefijos "thumb_" / "medium_" / "large_", patrones de CDN (Cloudinary,
   WordPress, Imgur). No es perfecto (misma foto en 2 CDNs no se pilla),
   pero captura el ~80% de los duplicados por redimensión. */
function normalizarUrlImagen(u) {
  if (!u) return '';
  let s = String(u).toLowerCase();
  /* 1) protocolo + host + path, sin query */
  s = s.split('?')[0].split('#')[0];
  /* 2) Cloudinary y similares: /c_scale,w_800/ , /w_800/, /h_600/ , /c_fill,w_400,h_400/ */
  s = s.replace(/\/(c_[a-z]+,?[a-z0-9_,]*|w_\d+|h_\d+|q_\d+|f_[a-z]+)+\//g, '/');
  /* 3) sufijos antes de la extensión: -800x600, _800x600, -1920x, _1920 */
  s = s.replace(/[-_]\d{2,5}x\d{2,5}(?=\.[a-z]{2,5}(?:$|\/))/g, '');
  s = s.replace(/[-_]\d{3,5}(?=\.[a-z]{2,5}(?:$|\/))/g, '');
  /* 4) prefijos de miniatura en el nombre del archivo */
  s = s.replace(/\/(thumb_|thumbs?\/|small_|medium_|large_|preview_|resized_|cropped-|cropped_)/g, '/');
  /* 5) WordPress estilo /wp-content/uploads/2023/01/foto-150x150.jpg (ya cubierto arriba) */
  /* 6) Imgur: a.imgur.com/XYZabcd[sml].jpg → el último char antes de la extensión indica tamaño */
  s = s.replace(/(imgur\.com\/[a-z0-9]{5,8})[sml]\.(jpe?g|png|webp|gif)$/i, '$1.$2');
  /* 7) parámetros de Google / Googleusercontent: =s400 =w800-h600 */
  s = s.replace(/=[swh]\d+(?:-[swh]\d+)*(?:-c)?$/i, '');
  return s;
}
function slugArchivo(s) {
  return (s || 'img').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}
/* v5.6: pHASH PERCEPTUAL por promedio (aHash). Decodifica con nativeImage de
   Electron, reduce a 8x8 grises y marca 1 cada píxel por encima del promedio.
   v7.2: añadimos un SEGUNDO hash — dHash (hash de diferencias) — que es
   mucho más robusto a cambios de brillo, contraste y restauración digital
   (que es lo que vio Diego con 3 fotos del mismo frame de Jorge Negrete,
   una restaurada, otra no). dHash reduce a 9x8 y marca 1 cuando el píxel
   es más brillante que el de su derecha → compara diferencias relativas,
   no valores absolutos. */
function _bitmap8(buf, w, h) {
  const img = nativeImage.createFromBuffer(buf);
  if (!img || img.isEmpty()) return null;
  const chico = img.resize({ width: w, height: h, quality: 'good' });
  const bm = chico.toBitmap();
  if (!bm || bm.length < w * h * 4) return null;
  const lum = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const b = bm[i * 4], g = bm[i * 4 + 1], r = bm[i * 4 + 2];
    lum[i] = 0.299 * r + 0.587 * g + 0.114 * b;
  }
  return lum;
}
function calcularPHash(buf) {
  try {
    if (!buf || buf.length < 1024) return null;
    const lum = _bitmap8(buf, 8, 8);
    if (!lum) return null;
    let suma = 0;
    for (let i = 0; i < 64; i++) suma += lum[i];
    const avg = suma / 64;
    let hash = '';
    for (let i = 0; i < 64; i++) hash += (lum[i] > avg) ? '1' : '0';
    return hash;
  } catch (e) { return null; }
}
function calcularDHash(buf) {
  try {
    if (!buf || buf.length < 1024) return null;
    const lum = _bitmap8(buf, 9, 8);   /* 9x8 → 8*8 = 64 comparaciones horizontales */
    if (!lum) return null;
    let hash = '';
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        hash += (lum[y * 9 + x] > lum[y * 9 + x + 1]) ? '1' : '0';
      }
    }
    return hash;
  } catch (e) { return null; }
}
function distanciaHamming(a, b) {
  if (!a || !b || a.length !== b.length) return 64;
  let d = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++;
  return d;
}
/* v7.2: umbrales subidos. aHash umbral de 6 → 10 para capturar restauraciones
   y recortes leves. dHash umbral también 10. Si CUALQUIERA de los dos dice
   "duplicada", se descarta. */
const UMBRAL_PHASH = 10;
const UMBRAL_DHASH = 13;   /* v7.3: subido de 10 a 13 — dHash es inmune a brillo/color, así que subirlo ataca restauraciones sin riesgo de tirar fotos de poses distintas (ésas difieren mucho en aHash) */

/* v6.0: Detector de texto en imágenes bajadas (filtro para rechazar fotos
   con letras encima que las arruinan). Delega el análisis al renderer, que
   reutiliza el modelo PaddleOCR ya empaquetado + TensorFlow.js. Comunicación
   por IPC con id dinámico y timeout. */
/* v7.0: con el detector OCR real, ya no usamos % de área sino el veredicto
   LIMPIA / SUCIA + motivo. Mantengo el pct por compatibilidad con el flujo
   anterior: 0 = limpia, 100 = sucia. */
const UMBRAL_TEXTO_PCT = 50;
const _pendientesTexto = new Map();
ipcMain.on('respuesta-detectar-texto', (_e, msg) => {
  if (!msg || !msg.id) return;
  const cb = _pendientesTexto.get(msg.id);
  if (cb) {
    _pendientesTexto.delete(msg.id);
    cb({ pct: typeof msg.pct === 'number' ? msg.pct : 0, detalle: msg.detalle || null });
  }
});
function analizarTextoEnImagen(buf, nombreArtista) {
  return new Promise((resolve) => {
    if (!ventana || !ventana.webContents || ventana.webContents.isDestroyed()) {
      return resolve({ pct: 0, detalle: null });
    }
    const id = crypto.randomBytes(8).toString('hex');
    const tmo = setTimeout(() => {
      _pendientesTexto.delete(id);
      resolve({ pct: 0, detalle: null });    // si tarda, no filtrar
    }, 30000);
    _pendientesTexto.set(id, (r) => { clearTimeout(tmo); resolve(r); });
    try {
      ventana.webContents.send('detectar-texto-imagen', { id, bytes: buf, artista: nombreArtista || '' });
    } catch (e) {
      clearTimeout(tmo);
      _pendientesTexto.delete(id);
      resolve({ pct: 0, detalle: null });
    }
  });
}

/* v7.0: handler para servir los modelos ONNX al renderer. Los modelos están
   empaquetados en resources/modelos/ junto a los otros (modelo_texto.js etc.). */
ipcMain.handle('leer-modelo-ocr', async (_e, nombre) => {
  const nom = String(nombre || '').replace(/[\\/]/g, '');
  const ruta = path.join(__dirname, '..', 'modelos', nom);
  try {
    const b = fs.readFileSync(ruta);
    return b;
  } catch (e) {
    throw new Error('no he podido leer el modelo ' + nom + ': ' + (e.message || e));
  }
});

/* v4.3: baja la imagen a MEMORIA y devuelve el buffer. Dejamos que el
   handler decida si guardarla (dedup por hash de contenido). */
async function descargarImagenBuf(url) {
  const r = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36'
    },
    signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 2048) throw new Error('imagen demasiado pequeña');
  return buf;
}

/* v7.1: detecta el formato real de la imagen por sus "magic bytes" (los
   primeros bytes del archivo). Devuelve la extensión correcta (sin punto)
   o null si no es un formato de imagen reconocido. Esto evita el caso que
   detectó Diego: una foto se bajó corrupta/truncada (o era un HTML con
   extensión .jpg) y Windows Photos no la pudo abrir. */
function detectarFormatoImagen(buf) {
  if (!buf || buf.length < 12) return null;
  const b = buf;
  /* JPEG: FF D8 FF */
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'jpg';
  /* PNG: 89 50 4E 47 0D 0A 1A 0A */
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'png';
  /* GIF: 47 49 46 38 ('GIF8') */
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'gif';
  /* WebP: 'RIFF' .... 'WEBP' */
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
      && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'webp';
  /* BMP: 'BM' */
  if (b[0] === 0x42 && b[1] === 0x4D) return 'bmp';
  /* AVIF / HEIC: ISO BMFF container con 'ftyp' en bytes 4-7, luego 'avif'/'heic'/'heix'/'mif1' */
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const marca = String.fromCharCode(b[8], b[9], b[10], b[11]);
    if (/avif|heic|heix|mif1|msf1|avis/i.test(marca)) return 'avif';
  }
  /* TIFF: little-endian 'II' 0x2A 0x00 o big-endian 'MM' 0x00 0x2A */
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2A && b[3] === 0x00) ||
      (b[0] === 0x4D && b[1] === 0x4D && b[2] === 0x00 && b[3] === 0x2A)) return 'tif';
  return null;
}

/* ============================================================
   v10.16: filtro ESTRICTO de rostro (contra foto Wikidata/Wikipedia).
   El renderer carga face-api y hace el embedding; aquí orquestamos.
   ============================================================ */
const UMBRAL_CARA_ESTRICTO = 0.52;   /* distancia euclidiana entre descriptores
                                        de 128-d: menor = más parecido. 0.52
                                        es "mismo rostro con variaciones de
                                        iluminación/edad/pose". >=0.60 → otra
                                        persona casi seguro. */
const UMBRAL_CARA_FLOJO = 0.60;      /* reserva de emergencia si Wikidata no
                                        aporta foto: por ahora igual que el
                                        estricto. */
let _refCaraCargada = false;         /* true cuando el renderer confirmó haber
                                        cargado el embedding de referencia */
let _refCaraPromesa = null;          /* Promise que resuelve cuando el renderer
                                        responde con el resultado de la carga */
let _refCaraResolve = null;

ipcMain.on('det-cara-ref-resp', (_e, msg) => {
  if (!msg) return;
  _refCaraCargada = !!msg.ok;
  if (_refCaraResolve) { _refCaraResolve(msg); _refCaraResolve = null; }
  const linea = msg.ok
    ? '· Referencia de cara cargada: ' + (msg.msg || '')
    : '· Sin referencia de cara (' + (msg.msg || 'no se pudo') + ') — no se filtra por rostro';
  if (ventana) ventana.webContents.send('img-progreso', { linea });
});

const _pendientesCara = new Map();
ipcMain.on('det-cara-verificar-resp', (_e, msg) => {
  if (!msg || !msg.id) return;
  const cb = _pendientesCara.get(msg.id);
  if (cb) {
    _pendientesCara.delete(msg.id);
    cb({ dist: typeof msg.dist === 'number' ? msg.dist : 0, info: msg.info || null });
  }
});

function verificarCaraRemoto(buf) {
  return new Promise((resolve) => {
    if (!_refCaraCargada || !ventana || !ventana.webContents || ventana.webContents.isDestroyed()) {
      return resolve({ dist: 0, info: { saltado: true, motivo: 'sin referencia' } });
    }
    const id = crypto.randomBytes(8).toString('hex');
    const tmo = setTimeout(() => {
      _pendientesCara.delete(id);
      resolve({ dist: 0, info: { saltado: true, motivo: 'timeout' } });
    }, 20000);
    _pendientesCara.set(id, (r) => { clearTimeout(tmo); resolve(r); });
    try {
      ventana.webContents.send('det-cara-verificar', { id, bytes: buf });
    } catch (e) {
      clearTimeout(tmo);
      _pendientesCara.delete(id);
      resolve({ dist: 0, info: { saltado: true, motivo: 'error enviando' } });
    }
  });
}

/* v12.3: helpers para elegir al XY correcto por oficio + sexo (mismos que en
   el recortador). */
function _normBasicoM(s) { return (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim(); }
function _oficioCoincideM(desc, hint) {
  const d = _normBasicoM(desc), h = _normBasicoM(hint);
  if (!h || !d) return false;
  const pal = h.split(/[^a-z0-9]+/).filter(w => w.length >= 3);
  const dw = d.split(/[^a-z0-9]+/);
  return pal.some(p => {
    if (d.indexOf(p) >= 0) return true;
    const raiz = p.slice(0, 3);
    return dw.some(w => w.indexOf(raiz) === 0);
  });
}
function _sexoDeEntidadM(c) {
  try {
    const v = c.P21 && c.P21[0] && c.P21[0].mainsnak.datavalue ? c.P21[0].mainsnak.datavalue.value.id : null;
    if (v === 'Q6581097') return 'male';
    if (v === 'Q6581072') return 'female';
  } catch (e) {}
  return null;
}
async function cargarReferenciaWikidata(nombre, pista, sexo) {
  _refCaraCargada = false;
  if (!nombre) return;
  if (ventana) ventana.webContents.send('img-progreso', { linea: '· Buscando foto de referencia de "' + nombre + '" en Wikidata...' });
  try {
    const base = 'https://www.wikidata.org/w/api.php?format=json&origin=*';
    const s = await fetch(base + '&action=wbsearchentities&type=item&limit=8&language=es&uselang=es&search=' + encodeURIComponent(nombre), { signal: AbortSignal.timeout(9000) }).then(r => r.json());
    const ids = ((s && s.search) || []).map(x => x.id);
    if (!ids.length) {
      if (ventana) ventana.webContents.send('img-progreso', { linea: '· Wikidata no devolvió candidatos — no se filtra por rostro' });
      return;
    }
    const e2 = await fetch(base + '&action=wbgetentities&props=claims|descriptions|labels|sitelinks&languages=es|en&ids=' + ids.join('|'), { signal: AbortSignal.timeout(9000) }).then(r => r.json());
    let mejor = null, mejorScore = -Infinity;
    for (const id of ids) {
      const ent = e2.entities[id];
      const c = (ent && ent.claims) || {};
      const esHumano = (c.P31 || []).some(x => x.mainsnak.datavalue && x.mainsnak.datavalue.value.id === 'Q5');
      if (!esHumano) continue;
      const desc = ((ent.descriptions || {}).es || {}).value || ((ent.descriptions || {}).en || {}).value || '';
      const fama = Object.keys(ent.sitelinks || {}).length;
      const oficioMatch = pista ? _oficioCoincideM(desc, pista) : false;
      const sexoEnt = _sexoDeEntidadM(c);
      const sexoMatch = sexo && sexoEnt && sexoEnt === sexo;
      const sexoMismatch = sexo && sexoEnt && sexoEnt !== sexo;
      const score = fama + (oficioMatch ? 100000 : 0) + (sexoMatch ? 10000 : 0) - (sexoMismatch ? 100000 : 0);
      if (score > mejorScore) {
        mejorScore = score;
        const p18 = c.P18 && c.P18[0] && c.P18[0].mainsnak.datavalue ? c.P18[0].mainsnak.datavalue.value : null;
        mejor = {
          nombre: ((ent.labels && (ent.labels.es || ent.labels.en)) || {}).value || nombre,
          fama,
          foto: p18 ? 'https://commons.wikimedia.org/wiki/Special:FilePath/' + encodeURIComponent(p18) + '?width=700' : null
        };
      }
    }
    if (!mejor || !mejor.foto) {
      if (ventana) ventana.webContents.send('img-progreso', { linea: '· Wikidata encontró a "' + (mejor && mejor.nombre || nombre) + '" pero sin foto (P18) — no se filtra por rostro' });
      return;
    }
    if (ventana) ventana.webContents.send('img-progreso', { linea: '· Enviando foto de "' + mejor.nombre + '" al detector de cara...' });
    const prom = new Promise((res) => { _refCaraResolve = res; });
    try { ventana.webContents.send('det-cara-ref-set', { url: mejor.foto, nombre: mejor.nombre }); } catch (e) {}
    /* esperamos hasta 15s a que el renderer confirme */
    await Promise.race([prom, new Promise(res => setTimeout(() => res({ ok: false, msg: 'timeout' }), 15000))]);
  } catch (e) {
    if (ventana) ventana.webContents.send('img-progreso', { linea: '· Fallo al buscar referencia en Wikidata: ' + (e.message || e) });
  }
}

ipcMain.handle('buscar-imagenes', async (_e, { query, cantidad, con, carpeta, nombreArtista, pista, sexo }) => {
  const nomArt = nombreArtista || query || '';
  /* v12.3: si Diego puso el OFICIO (pista), lo metemos en la búsqueda para que
     Google NO mezcle profesiones (ej. "Fulano actor" y no futbolistas). */
  const pistaLimpia = (pista || '').trim();
  const base0 = pistaLimpia ? `${query} ${pistaLimpia}` : query;
  const qFinal = con ? `${base0} con ${con}` : base0;
  if (ventana) ventana.webContents.send('img-progreso', { linea: 'Buscando: ' + qFinal });
  /* v10.16: carga asíncrona de la foto de referencia desde Wikidata/Wikipedia.
     No bloquea la búsqueda — se ejecuta en paralelo mientras se descargan los
     candidatos. Cuando llegue el momento de verificar la cara, si la ref ya
     está lista se usa; si no, se saltan los primeros filtros (fail-open).
     v12.3: respeta oficio + sexo para traer la foto del XY correcto. */
  cargarReferenciaWikidata(nomArt, pistaLimpia, sexo).catch(() => {});
  let resultados;
  let crudosPorFuente = {};
  try {
    resultados = await buscarEnTodasLasFuentes(qFinal, cantidad);
    crudosPorFuente = resultados._crudosPorFuente || {};
  }
  catch (e) {
    if (ventana) ventana.webContents.send('img-progreso', { linea: 'ERROR: ' + e.message });
    throw e;
  }
  if (ventana) ventana.webContents.send('img-progreso', { linea: 'Resultados crudos (3 fuentes, deduplicados): ' + resultados.length });
  /* v5.1: filtro por dominios de bancos de imágenes (watermark seguro). */
  const antesStock = resultados.length;
  resultados = resultados.filter(r => !urlEsStock(r.image) && !urlEsStock(r.source));
  const descStock = antesStock - resultados.length;
  if (descStock > 0 && ventana) ventana.webContents.send('img-progreso', { linea: 'Descartadas por marca de agua (Getty, Shutterstock, Alamy…): ' + descStock });
  /* v6.2: filtro por dominios de THUMBNAILS DE VIDEO (YouTube). Siempre tienen
     texto marketing encima. Diego vio ~11 de 30 fotos con texto en Lilia Prado,
     casi todas thumbnails de i.ytimg.com. */
  const antesThumb = resultados.length;
  resultados = resultados.filter(r => !urlEsThumbnailVideo(r.image) && !urlEsThumbnailVideo(r.source));
  const descThumb = antesThumb - resultados.length;
  if (descThumb > 0 && ventana) ventana.webContents.send('img-progreso', { linea: 'Descartadas por ser thumbnail de video (ytimg.com, YouTube): ' + descThumb });
  const descartadosPorTitulo = resultados.filter(r => (r.width || 0) >= 500 && (r.height || 0) >= 500 && tituloParecePoster(r.title)).length;
  if (descartadosPorTitulo > 0 && ventana) ventana.webContents.send('img-progreso', { linea: 'Descartadas por título (listas, pósters, artículos): ' + descartadosPorTitulo });
  const seleccion = priorizarImagenes(resultados, cantidad);
  if (ventana) ventana.webContents.send('img-progreso', { linea: 'Candidatas limpias: ' + seleccion.length + '  —  priorizadas por aspecto 16:9, cuadrado, 9:16' });
  try { fs.mkdirSync(carpeta, { recursive: true }); } catch (e) {}
  const paths = [];
  let descargadas = 0, fallidas = 0, repetidas = 0, repetidasPorUrl = 0, repetidasPercep = 0, rechazadasTexto = 0;
  /* v9.3: conteo de fotos descargadas con éxito por fuente de origen */
  const porFuente = { Google: 0, 'desconocida': 0 };
  const CONCURRENCIA = 8;
  let idx = 0, seqN = 0;
  let reservadas = 0;   // RESERVA ATÓMICA: cuenta slots ocupados O en vuelo
  const urlsVistas = new Set();
  /* v5.4: dedup por URL normalizada (misma foto a distintos tamaños). */
  const urlsNormalizadas = new Set();
  /* v5.6/v7.2: dedup PERCEPTUAL doble (aHash + dHash) para capturar
     también restauraciones y cambios de brillo/contraste. */
  const pHashesVistos = [];   // {ph: aHash, dh: dHash}
  /* v4.3: dedup por SHA1 del CONTENIDO. Pilla las imágenes idénticas
     aunque DDG las devuelva con URL distinta, Y las que ya tenías en
     la carpeta de otras búsquedas (se calculan de semilla). */
  const hashesVistos = new Set();
  /* existentes en la carpeta: seguimos la numeración desde el máximo
     y sembramos el set de hashes para no re-bajar lo que ya tienes */
  try {
    const nombres = fs.readdirSync(carpeta);
    const prev = nombres.map(n => {
      const m = /^(\d+)_/.exec(n); return m ? parseInt(m[1], 10) : 0;
    }).filter(n => n > 0);
    if (prev.length) seqN = Math.max.apply(null, prev);
    /* semilla de hashes — lectura rápida en disco, SHA1 + pHash por archivo */
    for (const n of nombres) {
      if (!/\.(jpe?g|png|webp|gif)$/i.test(n)) continue;
      try {
        const b = fs.readFileSync(path.join(carpeta, n));
        hashesVistos.add(crypto.createHash('sha1').update(b).digest('hex'));
        /* v5.6/v7.2: sembramos los dos hashes perceptuales */
        const ph = calcularPHash(b);
        const dh = calcularDHash(b);
        if (ph || dh) pHashesVistos.push({ ph: ph || '', dh: dh || '' });
      } catch (e) {}
    }
    if (hashesVistos.size && ventana) ventana.webContents.send('img-progreso', { linea: 'Semilla dedup: ' + hashesVistos.size + ' SHA1 + ' + pHashesVistos.length + ' pHash ya en la carpeta' });
  } catch (e) {}
  function nombreUnico(baseTitulo, ext) {
    const slug = slugArchivo(baseTitulo || 'img');
    const e = ext && typeof ext === 'string' ? ext : 'jpg';
    for (let intento = 0; intento < 100; intento++) {
      seqN++;
      const nom = String(seqN).padStart(3, '0') + '_' + slug + (intento > 0 ? '_' + intento : '') + '.' + e;
      const dst = path.join(carpeta, nom);
      if (!fs.existsSync(dst)) return { nom, dst };
    }
    const nomTs = String(seqN).padStart(3, '0') + '_' + slug + '_' + Date.now() + '.' + e;
    return { nom: nomTs, dst: path.join(carpeta, nomTs) };
  }
  async function worker(nWorker) {
    while (true) {
      /* STOP si ya hay cantidad slots reservados O no quedan candidatos */
      if (reservadas >= cantidad) return;
      if (idx >= seleccion.length) return;
      const mi = idx++;
      const r = seleccion[mi];
      if (!r || !r.image) continue;
      if (urlsVistas.has(r.image)) continue;
      urlsVistas.add(r.image);
      /* v5.4: si la URL normalizada ya se vio (misma foto a otro tamaño),
         saltamos sin siquiera descargar. Esto es ANTES del SHA1 porque el
         SHA1 solo pilla bytes-exactos. */
      const urlN = normalizarUrlImagen(r.image);
      if (urlN && urlsNormalizadas.has(urlN)) {
        repetidasPorUrl++;
        continue;
      }
      if (urlN) urlsNormalizadas.add(urlN);
      /* RESERVA ATÓMICA del slot ANTES de empezar a bajar.
         Como JS es monohilo, el check-and-increment entre workers
         es seguro mientras no haya await de por medio. */
      if (reservadas >= cantidad) return;    // doble check tras urlsVistas (sin await aún)
      reservadas++;
      try {
        /* v4.3: bajamos a memoria PRIMERO, calculamos SHA1, y si ya la
           teníamos (misma URL con nombre distinto, o copia byte-exacta
           en otra URL), la ignoramos sin tocar disco y liberamos el slot
           para que otra URL ocupe el hueco. */
        const buf = await descargarImagenBuf(r.image);
        /* v7.1: validar formato por magic bytes. Si no es imagen reconocida
           (truncada, HTML con extensión .jpg, formato raro), se descarta
           y se libera el slot — Windows Photos no la abriría de todas formas. */
        const extReal = detectarFormatoImagen(buf);
        if (!extReal) {
          reservadas--;
          fallidas++;
          if (ventana) ventana.webContents.send('img-progreso', { linea: 'FALLA: archivo no es una imagen válida (truncada o formato raro)' });
          continue;
        }
        const hash = crypto.createHash('sha1').update(buf).digest('hex');
        if (hashesVistos.has(hash)) {
          reservadas--;    // libera el slot: la buscamos otra
          repetidas++;
          if (ventana) ventana.webContents.send('img-progreso', { linea: 'REPETIDA (SHA1): ' + (r.title || '').slice(0, 60) });
          continue;
        }
        /* v5.6/v7.2: comparación PERCEPTUAL doble (aHash + dHash). Si cualquiera
           de los dos dice "duplicada" (restauración/recomprensión/recorte leve),
           se descarta. */
        const ph = calcularPHash(buf);
        const dh = calcularDHash(buf);
        if (ph || dh) {
          let dMinA = 64, dMinD = 64;
          for (const otra of pHashesVistos) {
            if (ph && otra.ph) {
              const d = distanciaHamming(ph, otra.ph);
              if (d < dMinA) dMinA = d;
            }
            if (dh && otra.dh) {
              const d = distanciaHamming(dh, otra.dh);
              if (d < dMinD) dMinD = d;
            }
            /* v9.1: cambio OR → AND. Antes rechazábamos si CUALQUIER hash
               disparaba, lo que descartaba muchas fotos distintas (misma
               composición pero contexto diferente). Ahora solo rechazamos
               cuando AMBOS hashes dicen "muy similar" → es la misma foto.
               Para fotos de un mismo tema con pose/encuadre distintos los
               hashes rara vez coinciden ambos. */
            if (dMinA < UMBRAL_PHASH && dMinD < UMBRAL_DHASH) break;
          }
          if (dMinA < UMBRAL_PHASH && dMinD < UMBRAL_DHASH) {
            reservadas--;
            repetidasPercep++;
            if (ventana) ventana.webContents.send('img-progreso', { linea: 'REPETIDA (perceptual aHash=' + dMinA + ', dHash=' + dMinD + '): ' + (r.title || '').slice(0, 50) });
            continue;
          }
          pHashesVistos.push({ ph: ph || '', dh: dh || '' });
        }
        /* v7.0: OCR real portado de la extensión. Devuelve limpia/sucia + motivo
           + texto leído. Si está sucia, descarta y libera slot; si limpia, sigue. */
        const veredicto = await analizarTextoEnImagen(buf, nomArt);
        const esSucia = (veredicto.detalle && veredicto.detalle.limpia === false) || veredicto.pct > UMBRAL_TEXTO_PCT;
        if (esSucia) {
          reservadas--;
          rechazadasTexto++;
          const motivo = (veredicto.detalle && veredicto.detalle.motivo) || 'texto';
          const leido = (veredicto.detalle && veredicto.detalle.textoLeido) || '';
          if (ventana) ventana.webContents.send('img-progreso', { linea: 'RECHAZADA (' + motivo + (leido ? ' «' + leido.slice(0, 40) + '»' : '') + '): ' + (r.title || '').slice(0, 40) });
          continue;
        }
        if (ventana) {
          const leido = (veredicto.detalle && veredicto.detalle.textoLeido) || '';
          ventana.webContents.send('img-progreso', { linea: '· limpia' + (leido ? ' (texto reconocido: «' + leido.slice(0, 40) + '»)' : '') + ': ' + (r.title || '').slice(0, 40) });
        }
        /* v10.16: filtro ESTRICTO de rostro contra la foto de referencia de
           Wikidata. Sólo se aplica si la referencia se cargó bien; si no, la
           imagen pasa (fail-open) para no bloquear a personas sin ficha. */
        if (_refCaraCargada) {
          const vcara = await verificarCaraRemoto(buf);
          const infoc = vcara.info || {};
          /* saltado = sin referencia o timeout: NO filtra */
          if (!infoc.saltado) {
            const dist = typeof vcara.dist === 'number' ? vcara.dist : 99;
            if (dist > UMBRAL_CARA_ESTRICTO) {
              reservadas--;
              rechazadasTexto++;  // reutilizamos el contador para que se vea en el resumen
              if (ventana) ventana.webContents.send('img-progreso', { linea: 'RECHAZADA (cara distinta, dist=' + dist + '): ' + (r.title || '').slice(0, 40) });
              continue;
            }
            if (ventana) ventana.webContents.send('img-progreso', { linea: '· cara OK (dist=' + dist + ', caras=' + (infoc.caras || 1) + ')' });
          }
        }
        hashesVistos.add(hash);
        /* v7.1: usamos la extensión real detectada en los magic bytes, no .jpg forzado */
        const { nom, dst } = nombreUnico(r.title, extReal);
        await fs.promises.writeFile(dst, buf);
        descargadas++;
        /* v9.3: contabiliza la fuente de origen */
        const f = r._fuente || 'desconocida';
        if (porFuente[f] !== undefined) porFuente[f]++;
        else porFuente[f] = 1;
        paths.push({ ruta: dst, ancho: r.width, alto: r.height, fuente: r.source, titulo: r.title });
        if (ventana) ventana.webContents.send('img-progreso', { linea: 'OK ' + descargadas + '/' + cantidad + ' [' + f.slice(0, 3) + ']: ' + nom + '  (' + r.width + 'x' + r.height + ')' });
      } catch (e) {
        /* liberar el slot al fallar para que otro worker pueda intentar otra URL */
        reservadas--;
        fallidas++;
        if (ventana) ventana.webContents.send('img-progreso', { linea: 'FALLA: ' + (e.message || e).slice(0, 80) });
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCIA }, (_, i) => worker(i)));
  if (ventana) ventana.webContents.send('img-progreso', { linea: 'LISTO. Guardadas ' + descargadas + ', repetidas por SHA1 ' + repetidas + ', por URL ' + repetidasPorUrl + ', perceptualmente ' + repetidasPercep + ', rechazadas por texto ' + rechazadasTexto + ', fallidas ' + fallidas });
  /* v9.7: enviamos el resumen por un canal IPC propio para que el renderer
     lo pinte en un recuadro VISIBLE en la UI (no se pierde en el log). */
  const resumen = { porFuente, crudosPorFuente, descargadas, pedidas: cantidad, fallidas, repetidas, repetidasPercep, rechazadasTexto };
  if (ventana) ventana.webContents.send('img-resumen-fuentes', resumen);
  return Object.assign({ carpeta, descargadas, fallidas, repetidas, imagenes: paths }, resumen);
});

ipcMain.handle('borrar-imagen', async (_e, ruta) => {
  try { fs.unlinkSync(ruta); return true; } catch (e) { return false; }
});

/* Lista las imágenes jpg/png ya presentes en una carpeta
   (para seed del dedup cross-ejecución) */
ipcMain.handle('listar-imagenes-carpeta', async (_e, carpeta) => {
  try {
    const items = fs.readdirSync(carpeta).filter(n => /\.(jpe?g|png|webp|gif)$/i.test(n));
    return items.map(n => path.join(carpeta, n));
  } catch (e) { return []; }
});

ipcMain.handle('carpeta-descargas-sistema', async () => {
  try { return app.getPath('downloads'); } catch (e) { return null; }
});

/* ============================================================
   v5.1 — BORRAR CACHÉ TOTAL
   Barre con un solo click todo lo que ClipCut acumula entre sesiones:
     · userData/descargas-url  — vídeos bajados por URL (yt-dlp)
     · userData/Cache          — caché HTTP del Chromium interno
     · userData/Code Cache     — JIT bytecode cache
     · userData/GPUCache       — texturas / shaders en disco
     · userData/DawnGraphiteCache y DawnWebGPUCache (si existen)
     · session.defaultSession.clearCache() (vacía el caché en memoria)
   Las carpetas {NOMBRE}_material del usuario NO se tocan: son su material.
   ============================================================ */
function _tamCarpeta(dir) {
  let bytes = 0, n = 0;
  try {
    const items = fs.readdirSync(dir, { withFileTypes: true });
    for (const it of items) {
      const sub = path.join(dir, it.name);
      try {
        if (it.isDirectory()) {
          const sr = _tamCarpeta(sub);
          bytes += sr.bytes; n += sr.n;
        } else {
          const st = fs.statSync(sub);
          bytes += st.size; n++;
        }
      } catch (e) {}
    }
  } catch (e) {}
  return { bytes, n };
}
function _borrarCarpeta(dir) {
  let bytes = 0, borrados = 0;
  try {
    const items = fs.readdirSync(dir, { withFileTypes: true });
    for (const it of items) {
      const sub = path.join(dir, it.name);
      try {
        if (it.isDirectory()) {
          const sr = _borrarCarpeta(sub);
          bytes += sr.bytes; borrados += sr.borrados;
          try { fs.rmdirSync(sub); } catch (e) {}
        } else {
          const st = fs.statSync(sub);
          bytes += st.size;
          fs.unlinkSync(sub);
          borrados++;
        }
      } catch (e) {}
    }
  } catch (e) {}
  return { bytes, borrados };
}
function _rutasCache() {
  const u = app.getPath('userData');
  return [
    dirDescargas,
    path.join(u, 'Cache'),
    path.join(u, 'Code Cache'),
    path.join(u, 'GPUCache'),
    path.join(u, 'DawnGraphiteCache'),
    path.join(u, 'DawnWebGPUCache'),
    path.join(u, 'blob_storage'),
    path.join(u, 'Service Worker', 'CacheStorage')
  ];
}
ipcMain.handle('tam-cache-total', async () => {
  let bytes = 0, n = 0;
  for (const d of _rutasCache()) {
    const r = _tamCarpeta(d);
    bytes += r.bytes; n += r.n;
  }
  return { bytes, n };
});
ipcMain.handle('borrar-cache-total', async () => {
  const t0 = _rutasCache().reduce((a, d) => {
    const r = _tamCarpeta(d);
    return { bytes: a.bytes + r.bytes, n: a.n + r.n };
  }, { bytes: 0, n: 0 });
  const r = await dialog.showMessageBox(ventana, {
    type: 'question',
    buttons: ['Borrar todo', 'Cancelar'],
    defaultId: 0,
    cancelId: 1,
    message: 'Borrar la caché de ClipCut',
    detail: 'Se liberan ' + (t0.bytes / 1048576).toFixed(1) + ' MB en ' + t0.n + ' archivo(s). '
          + 'NO se tocan tus carpetas de material ({NOMBRE}_material) ni los vídeos finales. '
          + 'Solo se vacían vídeos descargados por URL y la caché interna del navegador.'
  });
  if (r.response !== 0) return { ok: false, cancelado: true };
  let bytes = 0, borrados = 0;
  for (const d of _rutasCache()) {
    const b = _borrarCarpeta(d);
    bytes += b.bytes; borrados += b.borrados;
  }
  /* re-crear la carpeta de descargas-url que el resto del código asume existe */
  try { fs.mkdirSync(dirDescargas, { recursive: true }); } catch (e) {}
  /* además, vaciamos el caché en memoria del Chromium */
  try { if (ventana && ventana.webContents && ventana.webContents.session) await ventana.webContents.session.clearCache(); } catch (e) {}
  return { ok: true, bytes, borrados };
});

/* ============================================================
   v4.8 — PASO FINAL: ventana del Editor de clips integrada.
   No modifica nada de v4.7. Solo añade:
     · ventana nueva "editor" con preload compartido
     · handlers IPC para leer/escribir/listar/crear carpetas desde
       el renderer del editor
   El renderer del editor es editor/editor.html con el shim
   puente-electron.js por delante.
   ============================================================ */
let ventanaEditor = null;
ipcMain.handle('editor-abrir-ventana', async (_e, opts) => {
  opts = opts || {};
  const artista = String(opts.artista || '').trim();
  const modo = String(opts.modo || 'paso-final').trim();  // 'paso-final' | 'reutilizar'
  const materialRuta = String(opts.materialRuta || '').trim();
  const salidaRuta = String(opts.salidaRuta || '').trim();
  const maxFotos = parseInt(opts.maxFotos || 0, 10) || 0;

  if (ventanaEditor && !ventanaEditor.isDestroyed()) {
    try { ventanaEditor.focus(); return { ok: true, reusada: true }; } catch (e) {}
  }
  ventanaEditor = new BrowserWindow({
    width: 1180,
    height: 880,
    minWidth: 920,
    minHeight: 680,
    backgroundColor: '#0e1117',
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'recursos', 'icono.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  ventanaEditor.on('closed', () => { ventanaEditor = null; });
  const q = new URLSearchParams({
    artista: artista,
    modo: modo,
    material: materialRuta,
    salida: salidaRuta,
    maxFotos: String(maxFotos)
  }).toString();
  await ventanaEditor.loadFile(path.join(__dirname, 'renderer', 'editor', 'editor.html'), {
    search: q
  });
  return { ok: true };
});

ipcMain.handle('editor-listar-carpeta', async (_e, ruta) => {
  try {
    const items = fs.readdirSync(ruta);
    const out = [];
    for (const n of items) {
      const sub = path.join(ruta, n);
      let st;
      try { st = fs.statSync(sub); } catch (e) { continue; }
      if (!st.isFile()) continue;
      out.push({ nombre: n, ruta: sub, bytes: st.size, mtime: st.mtimeMs });
    }
    return out;
  } catch (e) { return []; }
});

ipcMain.handle('editor-crear-carpeta', async (_e, ruta) => {
  try { fs.mkdirSync(ruta, { recursive: true }); return true; } catch (e) { return false; }
});

ipcMain.handle('editor-existe-ruta', async (_e, ruta) => {
  try { fs.statSync(ruta); return true; } catch (e) { return false; }
});

/* DIAG v11.2d: log del paso final a Descargas\clipcut_diag.txt, para ver
   exactamente por que no se crea la carpeta. Solo escribe texto; no cambia
   el comportamiento del editor. */
ipcMain.handle('editor-diag-log', async (_e, linea) => {
  try {
    const p = path.join(app.getPath('downloads'), 'clipcut_diag.txt');
    fs.appendFileSync(p, '[' + new Date().toISOString() + '] ' + String(linea) + '\n');
  } catch (e) {}
  return true;
});

/* DIAG v11.3r: registro del RECORTADOR a Descargas\clipcut_recortador.txt.
   Solo escribe texto; no cambia como recorta. */
ipcMain.handle('recortador-diag-log', async (_e, linea) => {
  try {
    const p = path.join(app.getPath('downloads'), 'clipcut_recortador.txt');
    fs.appendFileSync(p, '[' + new Date().toISOString() + '] ' + String(linea) + '\n');
  } catch (e) {}
  return true;
});

ipcMain.handle('editor-escribir-archivo', async (_e, { ruta, bytes }) => {
  try {
    const dir = path.dirname(ruta);
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
    const buf = bytes instanceof Uint8Array ? Buffer.from(bytes) : Buffer.from(bytes.buffer || bytes);
    fs.writeFileSync(ruta, buf);
    return { ok: true, ruta };
  } catch (e) {
    throw new Error('no he podido escribir ' + ruta + ': ' + (e.message || e));
  }
});

/* v10.33: codifica un clip de IMAGEN con FFmpeg (software). El editor manda los
   fotogramas como JPEG concatenados; FFmpeg los lee por stdin (image2pipe) y
   saca un MP4 H264. Esto evita el codificador de video de Electron, que congela
   los clips de imagen de movimiento continuo. El recortador y el descargador no
   se tocan. */
ipcMain.handle('editor-ffmpeg-encode', async (_e, { bytes, w, h, fps }) => {
  return await new Promise((resolve, reject) => {
    try {
      const dirTmp = app.getPath('temp');
      const tmp = path.join(dirTmp, 'cc_clip_' + Date.now() + '_' + Math.floor(Math.random() * 1e9) + '.mp4');
      const args = ['-y', '-framerate', String(fps || 30), '-f', 'image2pipe', '-i', '-',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '18',
        '-movflags', '+faststart', tmp];
      const ff = spawn(EXE_FFMPEG, args, { windowsHide: true });
      let err = '';
      ff.stderr.on('data', (d) => { err += d.toString(); if (err.length > 20000) err = err.slice(-10000); });
      ff.on('error', (e) => reject(new Error('no pude lanzar ffmpeg: ' + (e.message || e))));
      ff.on('close', (code) => {
        if (code !== 0) { try { fs.unlinkSync(tmp); } catch (e) {} return reject(new Error('ffmpeg salió con código ' + code + ': ' + err.slice(-400))); }
        try { const out = fs.readFileSync(tmp); try { fs.unlinkSync(tmp); } catch (e) {} resolve(out); }
        catch (e) { reject(new Error('no pude leer el clip de ffmpeg: ' + (e.message || e))); }
      });
      const buf = bytes instanceof Uint8Array ? Buffer.from(bytes) : Buffer.from(bytes.buffer || bytes);
      ff.stdin.on('error', () => {});   /* si ffmpeg cierra el pipe, no tiramos el proceso */
      ff.stdin.write(buf);
      ff.stdin.end();
    } catch (e) { reject(e); }
  });
});

/* Sondea el título del vídeo ANTES de descargar, para enseñárselo al usuario. */
ipcMain.handle('titulo-url', async (_e, { url }) => {
  const env = Object.assign({}, process.env, { PATH: dirBin + path.delimiter + (process.env.PATH || '') });
  try {
    const out = await new Promise((res, rej) => {
      const p = spawn(EXE_YTDLP, ['--no-playlist', '--skip-download', '--print', 'title', url], { windowsHide: true, env });
      let o = '', e = '';
      p.stdout.on('data', d => o += d);
      p.stderr.on('data', d => e += d);
      p.on('error', rej);
      p.on('close', c => c === 0 ? res(o.trim()) : rej(new Error(e.slice(-200))));
    });
    return out || null;
  } catch (e) { return null; }
});

/* ============================================================
   v9.0 — STREAMING DEL RECORTADOR A DISCO
   ------------------------------------------------------------
   Fix definitivo de "Array buffer allocation failed":
   el renderer no acumula el MP4 final en RAM, lo escribe
   trocito a trocito al disco mientras monta.
   ============================================================ */
const _streamsRec = new Map();
let _contadorStreams = 0;

ipcMain.handle('recortador-abrir-stream', async () => {
  _contadorStreams++;
  const sid = _contadorStreams;
  const nombre = 'stream-' + Date.now() + '-' + sid + '.mp4';
  const ruta = path.join(dirStreamingRec, nombre);
  const fd = fs.openSync(ruta, 'w+');
  _streamsRec.set(sid, { ruta, fd, bytes: 0 });
  console.log('[recortador-stream] abierto sid=' + sid + ' -> ' + ruta);
  return sid;
});

ipcMain.handle('recortador-escribir-stream', async (_e, { sid, bytes, pos }) => {
  const st = _streamsRec.get(sid);
  if (!st) throw new Error('stream no encontrado: ' + sid);
  const buf = Buffer.from(bytes);
  fs.writeSync(st.fd, buf, 0, buf.length, pos);
  if (pos + buf.length > st.bytes) st.bytes = pos + buf.length;
  return { ok: true };
});

ipcMain.handle('recortador-finalizar-stream', async (_e, { sid, carpeta, nombreBase }) => {
  const st = _streamsRec.get(sid);
  if (!st) throw new Error('stream no encontrado: ' + sid);
  try { fs.fsyncSync(st.fd); } catch (e) {}
  try { fs.closeSync(st.fd); } catch (e) {}
  _streamsRec.delete(sid);

  const safe = (nombreBase || 'recortado').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'recortado';
  let destino = path.join(carpeta, safe + '.mp4');
  if (fs.existsSync(destino)) {
    const r = await dialog.showMessageBox(ventana, {
      type: 'question',
      buttons: ['Reemplazar', 'Guardar con otro nombre', 'Cancelar'],
      defaultId: 0, cancelId: 2,
      message: 'Ya existe "' + path.basename(destino) + '" en la carpeta.',
      detail: '¿Qué quieres hacer?'
    });
    if (r.response === 2) {
      try { fs.unlinkSync(st.ruta); } catch (e) {}
      return { cancelado: true };
    }
    if (r.response === 1) {
      let i = 2;
      while (fs.existsSync(path.join(carpeta, safe + '_' + String(i).padStart(2, '0') + '.mp4'))) i++;
      destino = path.join(carpeta, safe + '_' + String(i).padStart(2, '0') + '.mp4');
    }
  }
  try { fs.mkdirSync(carpeta, { recursive: true }); } catch (e) {}
  try {
    fs.renameSync(st.ruta, destino);
  } catch (e) {
    fs.copyFileSync(st.ruta, destino);
    try { fs.unlinkSync(st.ruta); } catch (e2) {}
  }
  const tam = (() => { try { return fs.statSync(destino).size; } catch (e) { return st.bytes; } })();
  console.log('[recortador-stream] finalizado sid=' + sid + ' -> ' + destino + ' (' + tam + ' bytes)');
  return { ok: true, ruta: destino, bytes: tam };
});

ipcMain.handle('recortador-abortar-stream', async (_e, { sid }) => {
  const st = _streamsRec.get(sid);
  if (!st) return { ok: true, noExistia: true };
  try { fs.closeSync(st.fd); } catch (e) {}
  try { fs.unlinkSync(st.ruta); } catch (e) {}
  _streamsRec.delete(sid);
  return { ok: true };
});

/* Limpieza al arrancar: borra temporales que quedaron de sesiones previas. */
app.whenReady().then(() => {
  try {
    for (const n of fs.readdirSync(dirStreamingRec)) {
      if (/^stream-\d+-\d+\.mp4$/.test(n)) {
        try { fs.unlinkSync(path.join(dirStreamingRec, n)); } catch (e) {}
      }
    }
  } catch (e) {}
});
