#!/usr/bin/env bash
# Publica una version nueva de ClipCut. Todas las ClipCut instaladas la
# bajan solas al abrirse (src/actualizador.js).
#
# Uso:  herramientas/publicar.sh "Que cambio en esta version"
#
# Antes: subir "version" en package.json (ej. 13.0.0 -> 13.1.0), commit y
# push a main. Este script construye el app.asar y deja en la rama
# "actualizacion" un unico commit con 2 archivos:
#   version.json          {version, archivo, sha256, size, notas, commit}
#   app-X.Y.Z.asar
# (se reescribe con --force para que el repo no crezca 50 MB por parche).
set -euo pipefail
RAIZ="$(cd "$(dirname "$0")/.." && pwd)"
cd "$RAIZ"
V="$(node -p "require('./package.json').version")"
NOTAS="${1:-Mejoras y arreglos}"
[[ "$V" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "version invalida en package.json: $V"; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "Hay cambios sin commit. Commit + push primero."; exit 1; }
REMOTO="$(git ls-remote origin refs/heads/main | cut -f1)"
[ "$(git rev-parse HEAD)" = "$REMOTO" ] || { echo "main local no esta subido a GitHub. Haz push primero."; exit 1; }
ACTUAL="$(curl -sfL "https://raw.githubusercontent.com/davrosito123-cmyk/clipapp/actualizacion/version.json?t=$(date +%s)" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).version)}catch(e){console.log("")}})' || true)"
if [ -n "$ACTUAL" ]; then
  MAYOR="$(node -e 'const a=process.argv[1].split(".").map(Number),b=process.argv[2].split(".").map(Number);for(let i=0;i<3;i++){if(a[i]!==b[i]){console.log(a[i]>b[i]?"si":"no");process.exit()}}console.log("no")' "$V" "$ACTUAL")"
  [ "$MAYOR" = si ] || { echo "Publicada ahora: v$ACTUAL. package.json tiene v$V: sube la version primero."; exit 1; }
fi

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
"$RAIZ/herramientas/construir_asar.sh" "$TMP/app-$V.asar"
SHA="$(sha256sum "$TMP/app-$V.asar" | cut -d' ' -f1)"
TAM="$(stat -c %s "$TMP/app-$V.asar")"
node -e '
const [v, sha, tam, notas, commit, salida] = process.argv.slice(1);
require("fs").writeFileSync(salida, JSON.stringify({ version: v, archivo: "app-" + v + ".asar",
  sha256: sha, size: Number(tam), notas, commit }, null, 2) + "\n");
' "$V" "$SHA" "$TAM" "$NOTAS" "$(git rev-parse HEAD)" "$TMP/version.json"

cd "$TMP"
git init -q && git checkout -q --orphan actualizacion
git add "app-$V.asar" version.json
git -c user.name="Diego Miranda" -c user.email="davrosito123-cmyk@users.noreply.github.com" commit -q -m "ClipCut v$V: $NOTAS"
git remote add origin "$(git -C "$RAIZ" remote get-url origin)"
git push -q --force origin actualizacion 2>&1 | grep -v "push negotiation\|expected 'acknowledgments'" || true
SUBIDO="$(git ls-remote origin refs/heads/actualizacion | cut -f1)"
[ "$SUBIDO" = "$(git rev-parse HEAD)" ] || { echo "ERROR: la rama actualizacion no quedo subida"; exit 1; }
echo "Publicada v$V  sha256=$SHA  bytes=$TAM"
echo "Comprobacion (lo que veran las ClipCut):"
curl -sL "https://raw.githubusercontent.com/davrosito123-cmyk/clipapp/actualizacion/version.json?t=$(date +%s)"
