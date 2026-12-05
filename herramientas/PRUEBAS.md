# Pruebas del actualizador (Linux + Electron 34 + Xvfb)

Prueban el ClipCut real (`src/main.js` completo) instalado en una carpeta
falsa, con un servidor local en lugar de GitHub.

```bash
export PRUEBAS=/tmp/clipcut_pruebas
mkdir -p $PRUEBAS && (cd $PRUEBAS && npm init -y >/dev/null && npm i electron@34)
herramientas/pruebas/preparar.sh          # arma A=12.99.0, B=13.0.0, C=13.0.1 (rota)
herramientas/pruebas/e2e.sh feliz         # A baja B, se cierra, reabre en B
herramientas/pruebas/e2e.sh huella_mala   # SHA-256 no coincide: no instala nada
herramientas/pruebas/e2e.sh rota          # C nunca abre ventana: vuelve a A y omite 13.0.1
```

Resultado esperado:

| escenario   | app.asar final | app.asar.anterior | omitidas     |
|-------------|----------------|-------------------|--------------|
| feliz       | B              | A                 | —            |
| huella_mala | A              | (no existe)       | —            |
| rota        | A              | A                 | ["13.0.1"]   |

En Windows además el ayudante espera a que se liberen los archivos
(reintenta 30 s) y usa `taskkill /T /F` para cerrar una versión rota.
