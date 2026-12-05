#!/usr/bin/env bash
# Arma 3 asar de prueba (A=12.99.0 vieja, B=13.0.0 buena, C=13.0.1 rota) con URL local
set -euo pipefail
ET="${PRUEBAS:-/tmp/clipcut_pruebas}"; mkdir -p "$ET"; REPO="$(cd "$(dirname "$0")/../.." && pwd)"
ASAR="${ASAR_BIN:-npx --yes @electron/asar@4.3.4}"
rm -rf $ET/build && mkdir -p $ET/build $ET/srv
for spec in "A 12.99.0 bien" "B 13.0.0 bien" "C 13.0.1 rota"; do
  set -- $spec; N=$1; V=$2; T=$3
  D=$ET/build/$N; mkdir -p $D
  cp -r $REPO/src $REPO/modelos $REPO/modelos_persona $REPO/recursos $REPO/package.json $REPO/BLINDAJE.md $D/
  node -e "const f='$D/package.json';const p=require(f);p.version='$V';require('fs').writeFileSync(f,JSON.stringify(p,null,2))"
  sed -i "s#'https://github.com/' + REPO + '/releases/latest/download/version.json'#'http://127.0.0.1:8765/latest/version.json'#; s#'https://github.com/' + REPO + '/releases/download/v' + v + '/app.asar'#'http://127.0.0.1:8765/v' + v + '/app.asar'#" $D/src/actualizador.js
  grep -q "127.0.0.1:8765/latest" $D/src/actualizador.js && grep -q "127.0.0.1:8765/v' + v" $D/src/actualizador.js
  if [ "$T" = rota ]; then
    printf "/* version rota de prueba: nunca abre ventana */\nrequire('electron').app.whenReady().then(()=>{ console.log('ROTA arrancada'); });\n" > $D/src/main.js
  fi
  $ASAR pack $D $ET/build/$N.asar
  echo "$N v$V $(stat -c %s $ET/build/$N.asar) $(sha256sum $ET/build/$N.asar | cut -c1-12)"
done
