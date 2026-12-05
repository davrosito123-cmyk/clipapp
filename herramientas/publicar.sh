#!/usr/bin/env bash
# Publica una version nueva de ClipCut en GitHub. Todas las ClipCut
# instaladas la bajan solas al abrirse (src/actualizador.js).
#
# Uso:  herramientas/publicar.sh "Que cambio en esta version"
#
# Antes: subir "version" en package.json (ej. 13.0.0 -> 13.1.0) y hacer
# commit + push. El tag vX.Y.Z se crea sobre el commit actual de main.
set -euo pipefail
RAIZ="$(cd "$(dirname "$0")/.." && pwd)"
REPO="davrosito123-cmyk/clipapp"
V="$(node -p "require('$RAIZ/package.json').version")"
NOTAS="${1:-Mejoras y arreglos}"
[[ "$V" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "version invalida en package.json: $V"; exit 1; }

if gh api "repos/$REPO/releases/tags/v$V" >/dev/null 2>&1; then
  echo "Ya existe la release v$V. Sube la version en package.json primero."; exit 1
fi

mkdir -p "$RAIZ/dist"
"$RAIZ/herramientas/construir_asar.sh" "$RAIZ/dist/app.asar"
SHA="$(sha256sum "$RAIZ/dist/app.asar" | cut -d' ' -f1)"
TAM="$(stat -c %s "$RAIZ/dist/app.asar")"
node -e '
const [v, sha, tam, notas, salida] = process.argv.slice(1);
require("fs").writeFileSync(salida, JSON.stringify({ version: v, sha256: sha, size: Number(tam), notas }, null, 2));
' "$V" "$SHA" "$TAM" "$NOTAS" "$RAIZ/dist/version.json"

ID="$(gh api --method POST "repos/$REPO/releases" \
  -f tag_name="v$V" -f target_commitish=main -f name="ClipCut v$V" \
  -f body="$NOTAS" -F draft=true --jq .id)"
echo "borrador creado: id $ID"

subir() {
  local archivo="$1" nombre="$2"
  gh api --method POST -H "Content-Type: application/octet-stream" \
    "https://uploads.github.com/repos/$REPO/releases/$ID/assets?name=$nombre" \
    --input "$archivo" --jq '.name + " " + (.size|tostring)'
}
subir "$RAIZ/dist/app.asar" app.asar
subir "$RAIZ/dist/version.json" version.json
# recien ahora se hace publica y "latest": las ClipCut la ven con todo completo
gh api --method PATCH "repos/$REPO/releases/$ID" -F draft=false -f make_latest=true --jq '.html_url'

echo "Publicada v$V  sha256=$SHA  bytes=$TAM"
echo "Comprobacion:"
curl -sL "https://github.com/$REPO/releases/latest/download/version.json"; echo
