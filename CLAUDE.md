# ClipCut (repo clipapp) — reglas para Claude

ClipCut es la app de escritorio de Diego Miranda (Windows, Electron 34):
Recortador de escenas (face-api + Human), Descargador de URLs (yt-dlp),
Editor de clips "PASO FINAL" y Descargador de imágenes.

**Siempre en español**, también mensajes intermedios y resúmenes.

## Cómo llega un parche a Diego (desde v13.0)

Ya no hay .bat ni zips por chat. Cada ClipCut instalada revisa GitHub al
abrirse (y cada 4 h), baja sola el `app.asar` nuevo, lo verifica (tamaño,
SHA-256, encabezado asar) y lo instala al reabrir. Si la versión nueva no
abre su ventana en 2 minutos, vuelve sola a la anterior y la marca como
omitida. Todo eso vive en `src/actualizador.js` (+ 10 líneas en `main.js`).

Para publicar un parche:

1. Editar el código respetando `BLINDAJE.md` (zonas prohibidas).
2. Subir `"version"` en `package.json` (13.0.0 → 13.1.0, etc.). Sin eso
   ninguna ClipCut se actualiza.
3. **Probar antes de publicar** (Diego lo exige: "pruébalo en tu sistema").
   Hay Electron 34 + Xvfb en el contenedor; las pruebas de punta a punta del
   actualizador están descritas en `herramientas/PRUEBAS.md`.
4. Commit + push a `main`.
5. `herramientas/publicar.sh "qué cambió"` → sube el tag anotado `vX.Y.Z`.
   El workflow `.github/workflows/publicar.yml` construye `app.asar` +
   `version.json` y crea la release "latest" (esta sesión no puede crear
   releases por API; el workflow sí). Revisar que terminó en verde.

Nunca romper `src/actualizador.js`: si una versión nueva lo rompe, las
ClipCut dejan de actualizarse y habría que volver a los .bat. Cualquier
cambio ahí se prueba con los 3 escenarios de `herramientas/PRUEBAS.md`.

## Qué NO está en el repo

Los binarios (ClipCut.exe/Electron, DLLs, `resources/bin`: yt-dlp, ffmpeg,
ffprobe, deno) no cambian con los parches. Están solo en la release fija
`instalador` → `ClipCut_completo.zip` (descarga completa para PCs nuevas),
que arma `.github/workflows/instalador.yml` desde la rama `instalador`
(el zip partido en trozos de 90 MB). Esa release nunca es "latest".

## Reglas de Diego que siguen vigentes

- BLINDAJE.md: recortador v4.7 sagrado, parche de memoria, OCR, preload.
- En `app.js` hay dos IIFE: lo de la #1 no se ve en la #2 (bug v12.4/12.5).
- Probar con jsdom/Electron antes de entregar. No entregar a medias.
- yt-dlp se autoactualiza al arrancar (`autoActualizarYtdlp`), no tocar.
