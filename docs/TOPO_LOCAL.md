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

- **Visor 3D: 600 000 caras.** Si la topografía tiene más caras, el visor dibuja una malla simplificada de 600 000 caras. Los cálculos (cortes, perfiles, estaciones y grilla) usan siempre la malla completa; la simplificada solo sirve para dibujar y para el apoyo visual del mapa de calor. La prueba de fotogramas por segundo se hizo: ≈110 FPS en Chrome y ≈92 en Firefox (órbita, 599 994 caras), por encima de 30. No hace falta bajar a 300 000 caras.
- **Memoria.** El motor wasm no devuelve su memoria al navegador. Por eso cada archivo usa un Worker nuevo, que se termina al cambiar o borrar la topografía. Medido: 63,75 MiB de wasm con la topografía real de 41 MB, y hasta 227 MiB con un STL de 160 MB. El de 160 MB se midió de forma sintética (cada triángulo del real dividido en 4; 158 MiB), solo en Chrome: con el navegador limitado a 3 GB (todo el navegador, sin swap) carga sin caerse, con pico de ≈1 360 MiB (1 354–1 379). Sobrevive con 1 200 MiB y muere con 1 100 MiB. Si falla al reservar la memoria, aparece «Memoria insuficiente en este equipo»; si falla a mitad de la carga, aparece un error genérico (pendiente de corregir). En ambos casos la subida manual queda disponible.
- **Formato.** Solo STL binario. Medido con la topografía real de 41 MB (829 677 caras) y con el STL sintético de 160 MB (3 318 708 caras). Los archivos mayores de 160 MB no están medidos.
- **Tamaños de cuerpo hacia el servidor.**
  - Cada petición de perfiles admite hasta `CONCILIACION_MAX_PROFILE_BODY_MB` (32 MB por defecto). Los lotes grandes se parten solos.
  - Hasta 2 000 secciones por lote y 200 000 nodos por sección. La grilla admite hasta 250 000 nodos.
  - El mapa de calor admite hasta 1 600 cortes (`heatmap_max_cuts`). Si se excede, el servidor responde 413 y conviene aumentar `longitudinal_step`.
  - La subida manual de la topografía completa usa el límite general, `CONCILIACION_MAX_UPLOAD_MB` (500 MB por defecto en `core/config.py`).
- **Almacenamiento bloqueado.** Si el navegador no deja guardar (por ejemplo, con el almacenamiento bloqueado o sin espacio), la topografía queda solo en memoria y hay que cargarla otra vez al recargar la página.
- **Firefox de Playwright (versión 148).** Ejecuta el wasm unas 7 veces más lento que el Firefox 160 del sistema. La causa no está verificada. Afecta solo a las pruebas automáticas, no al uso normal.
- **Rendimiento en equipos lentos.** Medido con el STL real de 41 MB (sin contar la pantalla: leer el archivo, calcular su huella y cortar las 92 secciones):
  - Equipo de referencia (Ryzen 9 9900X), con la app por `https` o `localhost`: 0,40 s en Chrome y 0,49 s en Firefox.
  - PC lento (el navegador limitado a medio núcleo de CPU): Chrome por `https` o `localhost` tarda 1,13 s. Chrome por `http` con IP de la red y Firefox tardan entre 2,0 y 2,5 s.
  - El objetivo inicial era 1,5 s. Se aceptó la diferencia porque no cambia ningún resultado.
  - Recomendación: usar la app por `https` o `localhost`.
  - Con el flujo completo de la app (desde elegir el archivo hasta ver las 92 secciones en pantalla) el tiempo es mayor: ≈1,0–1,2 s en el equipo de referencia y ≈3,1–3,8 s en el PC lento.

## Estado de la validación

| Qué | Estado | Fuente |
|---|---|---|
| Cargar el STL real de 41 MB, calcular la huella y cortar las 92 secciones (sin contar la pantalla), equipo de referencia | **Medido:** 0,40 s en Chrome y 0,49 s en Firefox, con `https` o `localhost`. Por IP de red (sin `https`): 0,71 s en Chrome y 0,50 s en Firefox. Cumple el presupuesto de 0,8 s | F6-rendimiento |
| Lo mismo en PC lento (el navegador limitado a medio núcleo de CPU) | **Medido:** Chrome con `https` o `localhost`, 1,13 s (cumple el objetivo de 1,5 s). Chrome por IP de red, 1,99 s; Firefox, 2,13 s con `https` y 2,50 s por IP de red. **Límite aceptado** (ver «Límites conocidos») | F6-rendimiento |
| Flujo completo de la app (desde elegir el archivo hasta ver las 92 secciones) | **Medido:** ≈1,0–1,2 s en el equipo de referencia y ≈3,1–3,8 s en PC lento. No cumple 0,8 s (referencia) ni 1,5 s (PC lento) | F6-rendimiento, F6-remedicion (r2) |
| Paridad con datos reales (resultados, perfiles, caché de extracción, mapa de calor, Excel, Word, PDF, DXF) | **Cumple:** 0 discrepancias bloqueantes y 1 informativa (una imagen del plano con 0,41 % de píxeles distintos). Diferencia máxima 0 en resultados, perfiles, caché y mapa de calor. Excel idéntico byte a byte; Word, PDF y DXF con el mismo contenido, pero no idénticos byte a byte | F6-paridad |
| Motor en el navegador: 92 secciones y 459 estaciones del mapa de calor; grilla de planta | **Cumple:** 92 de 92 secciones y 459 de 459 estaciones sin fallos. La grilla tiene la misma forma y máscara que la de referencia; diferencia de altura máxima 0,12 mm (ninguna por encima de 1 mm) | F6-paridad |
| Visor 3D con 599 994 caras (órbita de 10 s, con ventana) | **Cumple (≥ 30 FPS):** ≈110 FPS en Chrome y ≈92 en Firefox. No hace falta bajar a 300 000 caras | F6-rendimiento |
| Huella del archivo | **Cumple:** 19 ms con `crypto.subtle` (contexto seguro). Con `sha2` (contexto no seguro): 69 ms en Chrome y 74 ms en Firefox, al 100 %. Igual a `sha256sum` en las 8 corridas | F6-rendimiento |
| Pausas > 100 ms por la planta del Dashboard | **Cumple:** 0 en la rasterización general y en los 5 zooms (3 corridas, Chrome con contexto seguro). Tarea más larga: 18,5 ms (general) y 26,9 ms (zoom). Las pausas que quedan vienen del arranque, la carga de la topografía, el montaje del Dashboard y la Vista 3D | F6-remedicion (r5) |
| Memoria con un STL de 160 MB (sintético: cada triángulo del real dividido en 4; 3,3 M de caras, 158 MiB) | **Cumple** con un límite de 3 GiB para todo el navegador, sin swap: carga correcta en ambos contextos, sin cierre por falta de memoria. Pico: 1 354–1 379 MiB. Sobrevive con 1 200 MiB; con 1 100 MiB el sistema cierra el navegador. Solo Chrome | F6-memoria160 |
| Memoria con un STL de 160 MB si se agota a mitad de la carga | **Pendiente:** la pestaña sigue viva, pero el mensaje es «No se pudo procesar la topografía», no «Memoria insuficiente». Si falla al reservar la memoria, el mensaje es el correcto. Corrección propuesta, no aplicada | F6-memoria160 |
| Memoria en cargas repetidas (con GC forzado) | **Sin acumulación tras la corrección.** Chrome (contexto seguro, 6 cargas): el proceso renderer se mantiene en ≈373 MiB desde la carga 4. Firefox (contexto seguro): 1050 ± 5 MiB de la carga 5 a la 12. Antes de la corrección, Chrome crecía +31 a +39 MiB por carga. Un solo Worker vivo; 63,75 MiB de wasm constantes | F6-remedicion (r2), F6-rendimiento; Chrome: repeat-chrome-secure-cpu100-gc-after-fix.json |
| Errores de consola | **Sin errores de la topografía ni del motor.** Quedan 404 de sesión de la app (sin investigar) y avisos del visor 3D | F6-rendimiento, F6-remedicion (r5) |
| Almacenamiento del navegador bloqueado (sin OPFS ni IndexedDB) | **Cumple:** sin OPFS, la topografía se restaura desde IndexedDB (4 de 4 combinaciones). Sin OPFS ni IndexedDB, la recarga pide el archivo (4 de 4); el aviso se comprobó después de la corrección, solo en Chrome con contexto seguro | F6-rendimiento, F6-remedicion (r2) |
| Lectura de un archivo real: selector y arrastre | **Medido:** 1,07–1,26 s hasta las 92 secciones, con huella correcta en todas. El arrastre real desde el explorador del sistema **no medido** (se simuló) | F6-rendimiento |
| Edge | **No medido** (no está instalado en el equipo de pruebas) | F6-rendimiento |
| Safari | **Sin validar** | — |
| Escritorio (Electron) y versión portable | **No medido** | F6-rendimiento |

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
