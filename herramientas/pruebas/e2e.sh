#!/usr/bin/env bash
# Uso: e2e.sh ESCENARIO   (feliz | huella_mala | rota)
set -uo pipefail
ET="${PRUEBAS:-/tmp/clipcut_pruebas}"; mkdir -p "$ET"
ESC=$1
INST=$ET/inst; DATOS=$HOME/.config/ClipCut; LOG=$DATOS/clipcut_actualizador.txt
pkill -f "$INST/ClipCut" 2>/dev/null; pkill -f "http.server 8765" 2>/dev/null; sleep 1
rm -rf $INST && cp -r $ET/node_modules/electron/dist $INST && mv $INST/electron $INST/ClipCut
rm -f $INST/resources/default_app.asar
cp $ET/build/A.asar $INST/resources/app.asar
rm -rf $DATOS; mkdir -p $DATOS
rm -rf $ET/srv && mkdir -p $ET/srv/latest
case $ESC in
  feliz|huella_mala) NV=13.0.0; F=$ET/build/B.asar ;;
  rota) NV=13.0.1; F=$ET/build/C.asar ;;
esac
mkdir -p $ET/srv/v$NV && cp $F $ET/srv/v$NV/app.asar
SHA=$(sha256sum $F | cut -d' ' -f1); [ $ESC = huella_mala ] && SHA=$(echo -n x | sha256sum | cut -d' ' -f1)
echo "{\"version\":\"$NV\",\"sha256\":\"$SHA\",\"size\":$(stat -c %s $F),\"notas\":\"prueba\"}" > $ET/srv/latest/version.json
(cd $ET/srv && python3 -m http.server 8765 >/dev/null 2>&1 &)
sleep 1
export ELECTRON_DISABLE_SANDBOX=1
Xvfb :77 -screen 0 1400x1000x24 >/dev/null 2>&1 & XV=$!
export DISPLAY=:77
sleep 1
echo "== [1] abre ClipCut v12.99.0 (instalada) y espera la descarga"
$INST/ClipCut >$ET/app1.txt 2>&1 & P1=$!
for i in $(seq 1 60); do sleep 1; grep -q "lista para instalar\|no se pudo\|al dia" $LOG 2>/dev/null && break; done
sleep 2
cat $LOG
ls -la $INST/resources | grep -i asar
echo "== [2] cierra ClipCut (como el usuario)"
kill -TERM $P1; for i in $(seq 1 20); do kill -0 $P1 2>/dev/null || break; sleep 0.5; done
pkill -f "$INST/ClipCut" 2>/dev/null; sleep 1
echo "== [3] vuelve a abrir ClipCut"
$INST/ClipCut >$ET/app2.txt 2>&1 & P2=$!
ESPERA=40; [ $ESC = rota ] && ESPERA=170
for i in $(seq 1 $ESPERA); do sleep 1; grep -q "arranco bien\|restaurada\|NO se pudo restaurar\|pendiente descartado\|huella mala" $LOG 2>/dev/null && break; done
sleep 4
echo "---- log final ----"; cat $LOG
echo "---- archivos ----"; ls -la $INST/resources | grep -i asar
echo "app.asar      = $(sha256sum $INST/resources/app.asar | cut -c1-12)  (A=$(sha256sum $ET/build/A.asar|cut -c1-12) B=$(sha256sum $ET/build/B.asar|cut -c1-12) C=$(sha256sum $ET/build/C.asar|cut -c1-12))"
[ -f $INST/resources/app.asar.anterior ] && echo "anterior      = $(sha256sum $INST/resources/app.asar.anterior | cut -c1-12)"
echo "ok-flag: $(cat $DATOS/actualizacion_arranque_ok.txt 2>/dev/null)  omitidas: $(cat $DATOS/actualizacion_omitidas.json 2>/dev/null)  pendiente: $(cat $DATOS/actualizacion_lista.json 2>/dev/null)"
echo "procesos ClipCut vivos: $(pgrep -f "$INST/ClipCut" | wc -l)"
pkill -f "$INST/ClipCut" 2>/dev/null; pkill -f "http.server 8765"; kill $XV 2>/dev/null
