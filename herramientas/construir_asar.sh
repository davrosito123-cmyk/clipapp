#!/usr/bin/env bash
# Empaqueta el codigo de este repo en un app.asar igual al que trae ClipCut.
# Uso: herramientas/construir_asar.sh [ruta_salida]   (por defecto dist/app.asar)
set -euo pipefail
RAIZ="$(cd "$(dirname "$0")/.." && pwd)"
SALIDA="${1:-$RAIZ/dist/app.asar}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp -r "$RAIZ/src" "$RAIZ/modelos" "$RAIZ/modelos_persona" "$RAIZ/recursos" \
      "$RAIZ/package.json" "$RAIZ/BLINDAJE.md" "$TMP/"
mkdir -p "$(dirname "$SALIDA")"
ASAR_BIN="${ASAR_BIN:-}"
if [ -n "$ASAR_BIN" ]; then "$ASAR_BIN" pack "$TMP" "$SALIDA"
else npx --yes @electron/asar@4.3.4 pack "$TMP" "$SALIDA"; fi
echo "asar listo: $SALIDA ($(stat -c %s "$SALIDA") bytes)"
