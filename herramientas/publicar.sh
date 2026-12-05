#!/usr/bin/env bash
# Publica una version nueva de ClipCut. Todas las ClipCut instaladas la
# bajan solas al abrirse (src/actualizador.js).
#
# Uso:  herramientas/publicar.sh "Que cambio en esta version"
#
# Antes: subir "version" en package.json (ej. 13.0.0 -> 13.1.0), commit y
# push a main. Este script crea el tag anotado vX.Y.Z y lo sube; el
# workflow .github/workflows/publicar.yml construye app.asar, version.json
# y crea la release "latest" en GitHub.
set -euo pipefail
RAIZ="$(cd "$(dirname "$0")/.." && pwd)"
cd "$RAIZ"
V="$(node -p "require('./package.json').version")"
NOTAS="${1:-Mejoras y arreglos}"
[[ "$V" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "version invalida en package.json: $V"; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "Hay cambios sin commit. Commit + push primero."; exit 1; }
git fetch -q origin main --depth=1 || true
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main 2>/dev/null || echo x)" ] || { echo "main local no esta subido a GitHub. Haz push primero."; exit 1; }
if git ls-remote --tags origin "refs/tags/v$V" | grep -q .; then
  echo "Ya existe v$V en GitHub. Sube la version en package.json primero."; exit 1
fi
git -c user.name="Diego Miranda" -c user.email="davrosito123-cmyk@users.noreply.github.com" tag -a "v$V" -m "$NOTAS"
git push origin "v$V"
echo "Tag v$V subido. GitHub Actions publica la release en 1-2 minutos:"
echo "  https://github.com/davrosito123-cmyk/clipapp/actions"
echo "Comprobar despues:  curl -sL https://github.com/davrosito123-cmyk/clipapp/releases/latest/download/version.json"
