# Topografía local en el navegador

Guía de uso de la topografía local, de la rama `feat/topo-local`. El STL de la topografía se lee, se corta y se identifica en el navegador del usuario. El servidor recibe solo lo que necesitan los cálculos: perfiles por sección, una grilla de planta para los informes y los perfiles de las estaciones del mapa de calor. El diseño, los parámetros, la comparación, los informes, el agente IA y la tronadura siguen en Python, en el servidor.

Los contratos técnicos (formatos binarios, API, tablas) están en [TOPO_LOCAL_CONTRACT.md](TOPO_LOCAL_CONTRACT.md).

## Qué corre en el navegador y qué en el servidor

| Paso | Dónde | Notas |
|---|---|---|
| Lectura del STL binario y fusión de vértices | Navegador (Worker con wasm de Rust) | Ocurre en un Worker: la pestaña sigue respondiendo |
| Huella SHA-256 del archivo | Navegador | `crypto.subtle` en contexto seguro; `sha2` en el wasm si no |
| Corte de secciones, etapa A | Navegador (wasm) | Produce nodos crudos por sección |
| Etapa B (reparación de retrocesos, densificado), perfiles densos, diseño, parámetros, cumplimiento | Servidor (Python) | Mismo código que antes |
| Mapa de calor: cortes de las estaciones intermedias | Navegador | Solo las que faltan |
| Grilla de planta para los informes | Navegador, rasterizada; el servidor define la rejilla | |
| Malla del visor 3D y curvas de nivel | Navegador | Decimado a 600 000 caras |
| Registro de la huella, estado de la sesión, poda de perfiles | Servidor (SQLite) | |

## Qué viaja al servidor y qué no

| Dato | ¿Sale del navegador? | Tamaño | Dónde queda |
|---|---|---|---|
| Perfiles por sección (nodos crudos, `TPF1`) | Sí | ≈0,07 MB para 92 secciones | Base de datos, tabla `topo_profiles` |
| Perfiles de estaciones del mapa de calor (`TPF1`) | Sí | ≈0,35 MB para las 459 que faltan (techo ≈1,2 MB) | Base de datos, tabla `topo_profiles` |
| Grilla de planta (`TPG1`) | Sí | ≤ 1 MB (≤ 250 000 nodos) | Base de datos, tabla `topo_plan_grid` |
| Huella SHA-256, nombre del archivo, tamaño, número de caras, límites | Sí | Pocos bytes | Base de datos, tabla `topo_local` |
| **El STL** (la malla de triángulos) | **No** | 41 MB en la topografía de prueba | Solo en el navegador (OPFS o IndexedDB) |

El archivo no sale del equipo salvo que se active la subida manual (más abajo).

## Requisitos del navegador

- **Chrome, Edge y Firefox actuales** son los navegadores soportados. Las medidas de F0 se hicieron con Chrome 158, Chromium 147 y Firefox 160 (Linux, sin pantalla).
- **Safari: sin validar.** No hay equipo para probarlo. La app no lo bloquea: si el navegador no tiene lo necesario, pasa al modo servidor.
- Lo necesario: Worker de módulo y WebAssembly. Si falta cualquiera, la topografía se procesa en el servidor, como antes.
- **Contexto seguro (`https` o `localhost`).** El almacén OPFS exige contexto seguro. Accediendo por `http://` desde una IP de la red local no existe, y el navegador usa IndexedDB.
- **Huella.** En contexto seguro, `crypto.subtle` calcula el SHA-256 (≈19 ms para 41 MB, medido en F0). Si no, lo calcula `sha2` dentro del wasm, leyendo el archivo por trozos. Ambos caminos dan el mismo valor que `sha256sum`. El tiempo del camino `sha2` todavía no está medido.
- **Escritorio (Electron).** Sigue usando su sidecar de Python. No usa el motor del navegador.

## Cómo se carga la topografía

1. En el paso 1, arrastre un STL binario o haga clic en la zona de topografía. El aviso dice «Topografía (se procesa en este equipo)».
2. El navegador calcula la huella y guarda una copia del archivo en su almacén (OPFS o IndexedDB). Guarda como máximo tres topografías; expulsa la que lleva más tiempo sin usarse y nunca la de la sesión activa.
3. Registra la huella en el servidor. Si el servidor ya tiene una topografía que la zona de carga no conocía, la app pide confirmación para reemplazarla. En el paso 1, si la sesión ya tenía su topografía en el servidor, la reemplaza sin preguntar. En la zona del chat, en cambio, siempre pide confirmación antes de reemplazar una topografía ya cargada.
4. Cuando hacen falta perfiles (al procesar, al exportar o al abrir el mapa de calor), calcula solo los que faltan y los envía por lotes. Si cambia una sección, se recalcula solo esa.
5. El tablero muestra «Topografía procesada en este equipo», con la huella corta.

## Recargar la página y trabajar desde otro equipo

- **Recargar en el mismo navegador.** La topografía se vuelve a procesar desde el almacén; no hace falta cargar el archivo. La copia guardada se verifica con su huella antes de usarla.
- **Si este navegador no tiene la topografía** (se borró el almacenamiento del sitio, otro navegador o perfil, u otro equipo), la app muestra «Esta sesión usa una topografía que no está en este navegador». Cargue el mismo STL:
  - Si la huella coincide, la sesión continúa.
  - Si no coincide, la app muestra la huella que se esperaba y la que llegó. Puede cargar el archivo correcto o usar ese otro y descartar los resultados («Usar este archivo y descartar los resultados»).
- En la lista de sesiones recientes (`RecentSessionsDialog`), una sesión con topografía local indica si está en este navegador o solo tiene metadatos («Solo metadatos: cargue el archivo de nuevo»).
- Si no tiene el archivo en el otro equipo, use la subida manual. Con la topografía completa en el servidor, la sesión funciona como antes.

## Subida manual de la topografía (opcional)

- En el paso 1, bajo la zona de topografía, hay un interruptor: **«Subir la topografía al servidor (opcional)»**. Está apagado por defecto y se recuerda en este navegador (clave `conciliacion.uploadTopoToServer` en `localStorage`).
- Con el interruptor encendido, el archivo completo se envía al servidor, como antes, sin pedir confirmación.
- La subida reemplaza el registro local. Se borran los perfiles, la grilla, el mapa de calor y los resultados de la sesión, igual que con cualquier reemplazo de malla.
- Con el interruptor apagado (modo local), OBJ, PLY y DXF van a la subida manual y piden confirmación («¿Enviar la topografía completa al servidor?»). El STL ASCII se intenta en el navegador; si el motor lo rechaza, la app ofrece subirlo al servidor y lo sube solo al confirmar. En la zona del chat, la falta de memoria o un navegador incompatible también ofrecen la subida manual con confirmación; en el paso 1 solo muestran el aviso de error.

## Límites conocidos

- **Visor 3D: 600 000 caras.** Si la topografía tiene más caras, el visor dibuja una malla simplificada de 600 000 caras. Los cálculos (cortes, perfiles, estaciones y grilla) usan siempre la malla completa; la simplificada solo sirve para dibujar y para el apoyo visual del mapa de calor. La prueba de fotogramas por segundo (≥ 30 FPS en Chrome y Firefox con GPU) **aún no se ha hecho**. Si no se cumple, el límite baja a 300 000 caras.
- **Memoria.** El motor wasm no devuelve su memoria al navegador. Por eso cada archivo usa un Worker nuevo, que se termina al cambiar o borrar la topografía. Medido: 95 MiB de wasm para un STL de 41 MB. Un STL de 160 MB no se ha medido. Si el navegador no puede con el archivo, aparece «Memoria insuficiente en este equipo» y la subida manual queda disponible.
- **Formato.** Solo STL binario. Lo medido llega a 41 MB (829 677 caras). Los archivos mayores no están medidos.
- **Tamaños de cuerpo hacia el servidor.**
  - Cada petición de perfiles admite hasta `CONCILIACION_MAX_PROFILE_BODY_MB` (32 MB por defecto). Los lotes grandes se parten solos.
  - Hasta 2 000 secciones por lote y 200 000 nodos por sección. La grilla admite hasta 250 000 nodos.
  - El mapa de calor admite hasta 1 600 cortes (`heatmap_max_cuts`). Si se excede, el servidor responde 413 y conviene aumentar `longitudinal_step`.
  - La subida manual de la topografía completa usa el límite general, `CONCILIACION_MAX_UPLOAD_MB` (500 MB por defecto en `core/config.py`).
- **Almacenamiento bloqueado.** Si el navegador no deja guardar (por ejemplo, con el almacenamiento bloqueado o sin espacio), la topografía queda solo en memoria y hay que cargarla otra vez al recargar la página.
- **Firefox de Playwright (versión 148).** Ejecuta el wasm unas 7 veces más lento que el Firefox 160 del sistema. La causa no está verificada. Afecta solo a las pruebas automáticas, no al uso normal.

## Estado de la validación

| Qué | Estado | Fuente |
|---|---|---|
| Lectura y corte en el navegador (Chrome, Chromium y Firefox; sin pantalla) | Medido: ≈0,30 s para 41 MB y 92 cortes | Informe F0 (fuera del repositorio) |
| Paridad de los cortes con Python | Medido: 184/184 bit a bit en el oráculo de F0 | Informe F0 |
| Huella con `crypto.subtle` | Medido: ≈19 ms para 41 MB | Informe F0 |
| Equipo lento (cuota de CPU al 50 %) | Medido: 1,12 s para 41 MB (objetivo ≤ 1,5 s) | Informe F0 |
| Fotogramas del visor con GPU, Chrome y Firefox del sistema | **No medido** (F6.5a) | — |
| Prueba de extremo a extremo en Chrome y Firefox | **Pendiente** (F6.2) | — |
| Exportes idénticos antes y después (Excel, Word, PDF, DXF, mapa de calor) | **Pendiente** (F6.3) | — |
| Lectura desde un archivo real, contexto no seguro (`sha2`), cargas repetidas | **Pendiente** (F6.5b) | — |
| STL de 160 MB | **Pendiente** (F6.6) | — |
| Escritorio y versión portable | **Pendiente** (F6.7) | — |
| Safari | **Sin validar** | — |

## Qué hacer si aparece…

- **«Faltan perfiles de topografía»** (`localTopo.process.blocked`): cargue la topografía en este navegador y repita la acción.
- **«Análisis en curso…»**: mientras el análisis corre no se puede cambiar ni borrar la topografía ni la malla de diseño; espere a que termine. Si el servidor se reinició con un análisis a medias, ese análisis queda liberado y puede volver a ejecutarlo. El mismo texto aparece cuando otra corrida reemplaza a la suya.
- **«El archivo no coincide con la topografía de la sesión»**: cargue el STL correcto o use el otro archivo y descarte los resultados.
- **«Memoria insuficiente en este equipo»**: cierre otras pestañas o use la subida manual.
- **«Este navegador no puede ejecutar el motor local»**: use un navegador soportado o la subida manual.
- **«No hay espacio suficiente para guardar la topografía»**: libere espacio del sitio. Mientras tanto, la topografía sigue en memoria.
- **«El servidor y este navegador usan versiones distintas del cortador de perfiles»** (`cutter_version_mismatch`): recargue la aplicación, porque el navegador tiene código anterior.

## Para desarrollo

- El wasm está versionado en `web/src/engine/wasm/` (200 018 bytes; 83 182 bytes con gzip -9). Se reconstruye con `scripts/build_engine_wasm.sh` y el CI verifica el hash.
- Las pruebas del motor están en `engine/` (`cargo test --locked`) y en `web/src/engine/__tests__/`. Las pruebas de la API están en `tests/test_topo_local_*.py` y en `tests/api/`.
- Arquitectura general del repositorio: [ARCHITECTURE.md](../ARCHITECTURE.md).
