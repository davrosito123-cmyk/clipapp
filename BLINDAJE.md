# BLINDAJE ClipCut — zonas protegidas, zonas tocables, ritual

Base verificada: **v10.9** (Octubre 5, 2026)

Vale para todo lo que venga después. Si una futura versión toca una
zona protegida sin que Diego lo haya aprobado explícitamente ese turno,
hay que revertir ese cambio ANTES de empaquetar.

---

## 1. ZONAS PROHIBIDAS — NO TOCAR sin aprobación explícita de Diego

Si una versión necesita cambiar algo dentro de estas zonas, PRIMERO:
avisar en el chat, decir exactamente qué línea y por qué, esperar OK
de Diego, y SOLO entonces editar.

### 1.1 Recortador v4.7 (SAGRADO, nunca se toca)

| Fichero                                    | MD5 v10.9                            |
|--------------------------------------------|--------------------------------------|
| src/renderer/app.js                        | 4d75d850055143f5382209713f5e5ec4     |
| src/renderer/logica-escenas.js             | 9e8101a169ac3b4e720c71bb661e00f8     |
| src/renderer/vendor-mp4muxer.js            | de04434e82edcdff102aa53e42fab35b     |
| src/renderer/vendor-mp4box.js              | bb349fc30518cb0ecef11e10b01ed73b     |
| src/renderer/vendor-faceapi.js             | ab6d4bd28733f31b0eb2e56a631e38ee     |
| src/renderer/vendor-human.js               | f49b24768e51991ca35c352a30cff616     |
| src/renderer/paso-final-hook.js            | 911fa56e151edc06f0588b31191947d6     |

**Historia**: v4.7 funcionaba de maravilla. Cada intento de "mejorar"
estos ficheros (v7.6 a v8.7) rompió el recortador. v9.0 fijó la regla:
el recortador v4.7 es SAGRADO. Lo que haga falta mejorar se añade por
FUERA (parche inline en index.html, nuevos handlers en main.js), nunca
tocando estos ficheros.

### 1.2 Parche de memoria del recortador (v9.0, streaming a disco)

**Fichero**: `src/renderer/index.html`
**Zona**: línea 326 a línea ~468 (el bloque entre
`<!-- vXX.X: parche de memoria del recortador ... -->` y su `</script>`).

Contiene:
- `TargetStream = class extends StreamTarget` con `super({...})`
- `MuxerPatched = class extends MuxerOriginal` con `fastStart: false`
- `window.Mp4Muxer = new Proxy(Mp4Muxer, { get: ... })`
- `hacerMarker(id)` con MAGIC bytes `0xC7 0x1A 0xCC 0x75 0x74 0x53 0x54 0x52`

**Por qué protegido**: resuelve "Array buffer allocation failed" para
videos largos. Lo descubrimos después de 15 intentos fallidos
(v7.6 a v8.7). La combinación exacta de `class extends` + `super()` +
Proxy sobre getters inmutables es el único camino que funciona.
Tocar una línea = romper el recortador.

### 1.3 Detectores OCR y texto

| Fichero                                    | MD5 v10.9                            |
|--------------------------------------------|--------------------------------------|
| src/renderer/detector-texto-ocr.js         | 844218ab6b4c869c657152544ecf84fc     |
| src/renderer/detector-texto-imagen.js      | 18dcbef9f1bbfe462cd2dea746ea61f2     |

**Decisión Diego (5 oct 2026, 22:29)**: "QUEDÓ SUPER AUNQUE SE ESCAPA
UNAS FOTOS CON LETRAS, PERO ES MEJOR DEJARLO AHÍ Y YO LO ELIMINO,
PORQUE SI PONEMOS MÁS FILTROS ARRIESGAMOS LAS OTRAS FOTOS".

Ya probamos v10.4, v10.5, v10.6, v10.7 con OCR más estricto y rompieron
la app o tiraron fotos buenas. **No tocar los umbrales de OCR**.

### 1.4 Puentes IPC del preload

**Fichero**: `src/preload.js`
**MD5 v10.9**: a588a4f5a8a3f329f7e576719d201f24

Expone `window.ClipCut.*` al renderer: recortadorAbrirStream,
recortadorEscribirStream, recortadorAbortarStream, buscarImagenes,
etc. Si cambia la firma, se rompe TODO (recortador + descargador).

### 1.5 Parche de pista opcional en Wikidata

**Fichero**: `src/renderer/index.html`
**Zona**: línea 211 a ~323 (el bloque entre
`<!-- vXX.X: parche de pista opcional ... -->` y su `</script>`).

Filtra resultados de Wikidata con la pista opcional (actor/cantante/
político...) para no mezclar homónimos. Añadido en v8.0 por pedido
explícito de Diego. No tocar sin pedírselo.

---

## 2. ZONAS TOCABLES — se pueden cambiar sin preguntar

### 2.1 Descargador de imágenes (main.js, lógica Google)

**Fichero**: `src/main.js`
**Zonas**:
- `googleBuscarImagenesHeadless` (headless BrowserWindow)
- `googleBuscarImagenesClasico` (fallback)
- `googleBuscarImagenes` (orquestador)
- `clasificarAspecto`, `priorizarImagenes`, `tituloParecePoster`
- `DOMINIOS_STOCK`, `DOMINIOS_THUMBNAIL`
- `urlEsStock`, `urlEsThumbnailVideo`
- `PALABRAS_POSTER`

**REGLA GRABADA EN PIEDRA** (v10.9, descubierta leyendo recolector.js
de la extensión v1.9.1):

Google guarda las dimensiones como `[URL, ALTO, ANCHO]`, NO
`[URL, ANCHO, ALTO]`. En TODA regex que extraiga grupos de 3
números del JSON de Google:

```js
// m[2] = HEIGHT (alto), m[3] = WIDTH (ancho)
regexHit.push({ image: u, width: parseInt(m[3], 10), height: parseInt(m[2], 10), ... });
```

**NUNCA invertir ese orden.** Si un día una regex nueva captura
`\d+,\d+`, es ALTO primero y ANCHO después. Confirmado en recolector.js
línea 117: `{ url: u, alto: +m[2], ancho: +m[3] }`.

### 2.2 Resumen por fuente (UI)

**Fichero**: `src/renderer/index.html`
**Zona**: línea 470 hasta el final del script del resumen por fuente.
Solo pinta el recuadro visible. Modificable para cambios cosméticos.

### 2.3 UI del recortador (HTML visible)

**Fichero**: `src/renderer/index.html`, líneas 1 a ~210 (markup).
Modificable para cambios de layout, textos, pills, etc. OJO con no
tocar los IDs que app.js consume.

---

## 3. RITUAL para tocar algo PROHIBIDO

1. **Avisar en chat**: "Voy a tocar [zona 1.X]. Razón: [...]."
2. **Esperar OK explícito de Diego**.
3. **Antes de editar**: tomar MD5 del fichero actual.
4. **Después de editar**: tomar MD5 del fichero nuevo.
5. **Actualizar BLINDAJE.md** con el MD5 nuevo + nota de qué cambió.
6. **Probar que la app abre** antes de empaquetar.

---

## 4. VERIFICAR BLINDAJE (cualquier versión futura)

Script PowerShell que Diego puede correr desde la carpeta de ClipCut
antes de aceptar un parche nuevo. Copia esto en un `.ps1` o pégalo
directo en PowerShell:

```powershell
$esperado = @{
  "src/renderer/app.js"                    = "4d75d850055143f5382209713f5e5ec4"
  "src/renderer/logica-escenas.js"         = "9e8101a169ac3b4e720c71bb661e00f8"
  "src/renderer/vendor-mp4muxer.js"        = "de04434e82edcdff102aa53e42fab35b"
  "src/renderer/vendor-mp4box.js"          = "bb349fc30518cb0ecef11e10b01ed73b"
  "src/renderer/vendor-faceapi.js"         = "ab6d4bd28733f31b0eb2e56a631e38ee"
  "src/renderer/vendor-human.js"           = "f49b24768e51991ca35c352a30cff616"
  "src/renderer/paso-final-hook.js"        = "911fa56e151edc06f0588b31191947d6"
  "src/renderer/detector-texto-ocr.js"     = "844218ab6b4c869c657152544ecf84fc"
  "src/renderer/detector-texto-imagen.js"  = "18dcbef9f1bbfe462cd2dea746ea61f2"
  "src/preload.js"                         = "a588a4f5a8a3f329f7e576719d201f24"
}
foreach ($k in $esperado.Keys) {
  $real = (Get-FileHash -Algorithm MD5 $k).Hash.ToLower()
  if ($real -eq $esperado[$k]) { Write-Host "OK  $k" -ForegroundColor Green }
  else { Write-Host "CAMBIADO  $k ($real)" -ForegroundColor Red }
}
```

Si alguno sale CAMBIADO, es señal de que una versión tocó zona
blindada sin pasar por el ritual.

---

## 5. HISTORIAL DE DECISIONES

| Fecha       | Decisión                                                      |
|-------------|---------------------------------------------------------------|
| 5 oct 2026  | Recortador v4.7 declarado SAGRADO (tras 15 intentos v7.6-v8.7)|
| 5 oct 2026  | v9.0: parche de memoria por streaming a disco funciona        |
| 5 oct 2026  | v10.9: fix orden ALTO/ANCHO en regex de Google (= bug grande) |
| 5 oct 2026  | Diego: no más filtros OCR, prefiero borrar manualmente        |
| 5 oct 2026  | BLINDAJE.md creado. Base confirmada = v10.9                   |
