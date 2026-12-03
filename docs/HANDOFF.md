# Continuidad para agentes de codificación

## Producción r16–r19 y PR a main — 3 de diciembre de 2026

Estado: el N100 corre **r19**, commit `f34d970` (rama `deploy/r16-topo-local`), desde el 3 de diciembre de 2026 a las 18:25 (-03). Artefactos desplegados: API `sha256:b3ca677018d5…` y web `sha256:19bfdd97d7b3…`. La web se compiló con `VITE_AI_FIRST=true` y `VITE_AI_CHAT=true`.

Rollback: descrito en `~/conciliacion/despliegues/r19-20261203-f34d970/DEPLOY.txt` en el N100; tags `rollback-*-pre-r19`. Respaldo previo: 15 sesiones y 1.836 resultados, con ensayo sin pérdidas.

**Cadena de versiones**

| Versión | Commit | Contenido |
|---|---|---|
| r16 | `b68ef50` | Merge de producción r15 (`a1b71ef`) con `main` `c0da922` (PR #49: topografía local, espacio IA, dashboard) |
| r17 | `fb4de3c` | Tronadura › Datos vuelve a hacer scroll. El envoltorio `.workspace-view` de `d6e1d25` rompía la cadena de alturas: el botón Importar quedaba inalcanzable y no se importaban pozos |
| r18 | `ae6eadf` | Pozos 3D como la figura de Streamlit: collares de tamaño constante en pantalla, Turbo por kg 0–1.000, trayectorias grises, barra de color, leyenda y «Encuadrar pozos». La variable por defecto ya no cae en PF sin valores |
| r19 | `40ca4fa` | Destino de mapeo «Carga total (kg)» (`Kilos_Cargados_real`, alias `KILOS_CANDIDATES`); cargas de columna y de fondo como variables 3D; aviso `CHARGE_TOTAL_UNMAPPED`. No promueve carga parcial a total y no cambia `BLAST_ALGORITHM_VERSION` |
| r19 | `f34d970` | Ejes 3D Este/Norte/Elevación en coordenadas reales. En Explorar se ajustan a los pozos; casilla «Ejes» |

**Verificación**

- Vitest: 3.826 aprobadas y 7 omitidas en 275 archivos.
- `npx tsc -b`: OK. ESLint: 0 errores; advertencia preexistente en `e2e/blast-colors.spec.ts`. `npm run build`: OK.
- Backend, suite completa sobre `40ca4fa`: 7.496 aprobadas, 17 omitidas y 1 fallo de entorno en `tests/test_r8_report_time.py` (módulo ausente en el `.venv` del worktree; 7/7 con el `.venv` principal).
- Backend, sobre `f34d970`, subconjunto blast/mapping/column/tronadura: 1.153 aprobadas y 2 omitidas (el commit de ejes es solo web).
- `test_pipeline.py`: OK.
- Navegador (Playwright sobre copia local de r19 con 630 pozos sintéticos): pozos coloreados por kg, ejes legibles y scroll de importación verificado en 1600×1000 y 1366×760.

**Pendiente**

- El agente IA no está disponible en producción: `strata.service` inactivo desde el 25 de noviembre de 2026; un `llama-server` de LM Studio ocupa las 4 GPU; `LMSTUDIO_BASE_URL` apunta a `:8080` y responde `connection refused`. No se tocó sin autorización.
- Falta la validación del usuario con sus pozos reales en la nueva vista 3D.
- Limitaciones de la vista 3D: las etiquetas de ejes no rotan; con un solo pozo, un eje puede quedar sin ticks; el picking de collares ignora la oclusión; la casilla «Ejes» no se recuerda; la franja de leyenda inferior de Explorar duplica la barra.
- No se deriva carga total = fondo + columna.
- Ramas experimentales NO incluidas: `perf/rust-native`, `perf/stl-subida-gzip`, `perf/process-optimization`.

## Agente de IA, ola 2 — 15 de noviembre de 2026

Estado: ola 2 del agente conversacional **verificada localmente**, en la rama `feat/ai-agent-wave2` con **7 commits locales sin push** (6 de código y 1 de documentación). La rama de integración de despliegue `deploy/r11-agent-wave2` fusiona `feat/ai-agent-wave2` en producción `8343092` (inestabilidades DXF). Pendiente la validación con el modelo en vivo, la revisión del usuario en la instancia, el push y la PR.

| Commit | Contenido |
|---|---|
| `7faa214` | Reprocesar respeta la configuración guardada |
| `e6e92fb` | Tolerancias y exportación con filtros |
| `a2b4f9a` | Memoria y contexto de pantalla |
| `bc35611` | Tronadura de solo lectura |
| `a4a147a` | Editar, borrar y generar secciones por curva |
| `e79b570` | Correcciones de la revisión adversarial |

**Alcance**

- El agente pasa de 14 a **21 herramientas**. Nuevas: `get_settings`, `get_blast_summary`, `get_blast_correlation`, `get_blast_damage_model`, `update_section`, `delete_section` y `generate_sections_curve`.
- `export_report` admite `sector`, `section`, `levels_by_sector`, `project` y `author`.
- `query_results` agrega `nominal_levels` y `levels_truncated`.
- `POST /ai/chat` acepta `ui_context.selected_section_id`.
- Compactación del historial a 48.000 caracteres.

**Contrato**

- El evento `tool_result` tiene el campo opcional `download`.
- Bermas: cumplimiento solo con mínimo. CUMPLE si el ancho real es ≥ `min`; NO CUMPLE si es menor; no hay banda FUERA DE TOLERANCIA.
- Estado de densidad en tronadura: `SAVED` o `DEFAULT`.
- `add_section_click` pide confirmación cuando ya hay resultados.
- La confirmación muestra los parámetros.

**Verificación** (última ejecución del coordinador)

- Backend: 4.960 aprobadas y 2 omitidas, con `CONCILIACION_DATA_DIR` vacío y `MemoryMax=6G`.
- `test_pipeline.py`: OK.
- Vitest: 1.754/1.754 en 152 archivos.
- `tsc -b`, lint (0 errores; 1 advertencia preexistente) y build: OK (medido sobre la rama rebasada en `e8b4c2d`).
- Revisión adversarial G3 con dos lentes: REQUEST_CHANGES (1 ALTA y 8 MEDIA en total). Todos los hallazgos se adoptaron y se cerraron en `e79b570`.

**Datos reales**

Sesión con `f12b_v2.2.stl` y `TOPO_NOVIEMBRE_021126_relimit.stl`:

- `query_results`: 3.989 B; 28 cotas nominales, iguales a `GET /export/levels`.
- Score ponderado: 37,44, igual al dashboard.
- Exportación Excel, sector Norte, cotas 3065 y 3050: 11 bancos.

Tronadura con `enaex_pozos_tronadura_2026.xlsx` (14.204 pozos tras consolidación):

- Resumen: 848 B.
- Correlación: filas idénticas al REST en 10 secciones (S-03: 35 pozos, 135,3 g/t).
- Modelo de daño: 0 puntos.

**Pendiente**

- Validación en vivo con el modelo (G2): el host de LM Studio `192.168.100.169` no respondió el 15 de noviembre.
- Revisión del usuario en la instancia.
- Push y PR.

**Registrado, sin corregir**

- URL de exportación larga detrás de un proxy de 8 KB.
- Inyección de fórmulas en Excel por REST (preexistente).
- 14 errores `fixture 'client' not found`, solo si se ejecutan juntos `tests/api/test_settings.py` y `tests/api/test_ai_agent_chat.py` en una invocación parcial; la suite completa pasa.
- Hallazgos R5 de núcleo de tronadura: agregado de densidad por defecto, etiqueta de `bench_height_source` y nombre `energy_coverage_kg_fraction`.
- La selección de plano del dashboard (estado local en `Dashboard.tsx`) no llega a `ui_context` del chat.
- `length_up` y `length_down` no pueden volver a automático desde el agente.

## Inestabilidades DXF — estado de T16

Rama `feat/instabilities-dxf`, con commits locales sin push; consultar `git log` y el plan para el HEAD y la continuidad. Guía: [INESTABILIDADES_DXF.md](INESTABILIDADES_DXF.md). El coordinador verificó la suite completa final: **4809 aprobadas, 9 omitidas, 15 advertencias, 211,18 s, exit 0**; UI+dominio: **727 aprobadas**. Las omisiones corresponden a 2 pruebas legacy de blast advisor, 5 de sidecar Electron y 2 por webdist ausente; ninguna prueba DXF omitida.

En navegador real `http://127.0.0.1:8503` se cargaron dos DXF (9 polígonos). F12: diseño `f12b_v2.2.stl` (237 KB), topografía `TOPO_NOVIEMBRE_031126__relimit.stl` (41,5 MB), tres secciones de control, 31 filas y 2 afectadas por fallback de diseño `MISSING`, sin confirmar material real. F9: diseño `f09w_v11.stl` (234 KB) con la misma topografía; una sección, 8 filas, ninguna afectada en esa sección y banda real 2930–2945,23 m visible. Dashboard y perfil visibles; plano con 18 trazas de inestabilidades y una leyenda. Las seis hojas del Excel core real fueron idénticas celda a celda antes y después del cruce, con filas oficiales intactas. Los datos reales no se versionan.

**Pendiente:** validación del usuario y confirmación de los pares STL; esta verificación técnica acotada no es certificación operacional. Fase B web/API/IA pendiente.

## Rediseño de informes — 14 de noviembre de 2026

Estado en [REPORT_REDESIGN_HANDOFF.md](REPORT_REDESIGN_HANDOFF.md): rama `feat/report-redesign` con diez commits locales sin push sobre `c229d6f`; exportaciones web rediseñadas y verificadas. Pendiente la revisión del usuario en el navegador y la decisión de reprocesar la sesión real. La tabla al pie de la página con seis perfiles es obligatoria.

## Continuación — 9 de noviembre de 2026: agente de IA conversacional (chat flotante web)

Estado: v1 geotécnica del agente **completa y verificada** en `feat/ai-agent-chat` (16 commits sobre `origin/main`, sin push). Plan aprobado: `docs/AI_CHAT_AGENT_PLAN.md`; inventario: `docs/AI_CHAT_AGENT_INVENTORY.md` (64 endpoints: 16 cubiertos por 14 herramientas / 33 candidatos ola 2 / 7 solo-frontend / 8 excluidos).

**Qué se construyó**: backend del agente (`core/ai_v2/agent/`: catálogo congelado de 14 herramientas, política fail-closed, bucle NDJSON con confirmaciones server-side single-use, guardarraíles máx-2-confirmaciones/sin-reintento/cap-8), handlers wrappers finos (`api/ai_agent_handlers.py` READ + `api/ai_agent_write_handlers.py`), endpoints `/api/v1/ai/chat|confirm|conversation/{id}` con claim-then-stream (404/410/409) y conversación server-side SQLite, UI flotante (`web/src/components/ai-chat/`: solo-texto, restauración de historial, descargas por tabla determinista, i18n ES/EN, a11y), y hardening: claim atómico compartido UI↔agente (`db.try_begin_process`), reset single-owner, bootstrap de sesión en los 4 endpoints de IA, ciclos de import rotos (deferral en handlers + bottom-relocation en write_handlers con contrato monkeypatch preservado).

**Despliegue (matriz)**: Pages: operador fija repo var `VITE_AI_CHAT` (off por defecto). Docker: build-arg `VITE_AI_CHAT=true` (default false). Portable Electron: `VITE_AI_CHAT="true"` automático + sidecar fija `CONCILIACION_AI_CHAT_ENABLED=true`, `CONCILIACION_AI_LOCAL_ONLY=1`, `CONCILIACION_WORKERS=1` **después** de los spreads (el entorno padre no puede degradarlas). Backend corporativo: `CONCILIACION_AI_CHAT_ENABLED=true`, `CONCILIACION_AI_LOCAL_ONLY=1`, `CONCILIACION_WORKERS=1`, `CONCILIACION_LMSTUDIO_BASE_URL=http://host-ia-interno:1234/v1` (red interna; jamás público ni VITE_*), `CONCILIACION_LMSTUDIO_DEFAULT_MODEL=<id>`.

**Gates finales (ejecución propia del agente)**: pytest `--ignore=tests/test_openblast.py` → **3.585 passed / 2 skipped / 0 failed** (colección 3.626 total / 3.587 sin openblast; el fallo intermedio de la allowlist CI se corrigió en `04846bf`); vitest completo **1.492/1.492**; `tsc -b` + build limpios; ESLint 0 errores (1 warning preexistente ajeno); Electron `node --test lib/spawn-sidecar.test.js` → **8/8**; revisión adversarial 2 lentes: datos/contratos **CLEAN 7/7**, anti-spoof sólido.

**Riesgos conocidos**: (1) terminación abrupta durante pipeline deja la sesión en `running` sin recovery (`GET /session/recovery` no resetea; sin lease por diseño); (2) turnos concurrentes en la misma conversación = last-writer-wins de historial (sin bypass de seguridad; fix sketch en el plan §T7); (3) GET/DELETE de conversación desconocida puede crear la fila de sesión (inocuo, idempotente); (4) auditoría solo con `{name, invocation_id, args_sha256}` — nunca coordenadas ni texto del usuario.

**Pendiente del usuario**: (1) T6 — cargar en LM Studio un modelo pequeño con tool-calls (candidatos: `qwen3.8-flash-next`, `qwen3.8-35b-a3b-distill`, `gemma-4-26b-a4b`; el 27B q6 no es viable en 16 GB de VRAM) y comunicar el id exacto; (2) ola 2 — alcance (completa / núcleo / settings-sesión) según el inventario. Sin push hasta autorización.

## Continuación — 8 de noviembre de 2026: memoria de la demo pública

Cierre documental del dimensionamiento de la demo pública en Render, medido con los archivos reales; no es una validación operacional de la demo desplegada. La rama `fix/demo-upload-memory` está fusionada a `main` (PR #30, commit de fusión `15a78e9`) y `render.yaml` deja `CONCILIACION_MAX_UPLOAD_MB=16` como salvaguarda de la instancia gratuita.

Picos de memoria medidos:

| Escenario | Pico |
|---|---|
| Topografía real (41 MB, 417.669 vértices): solo subida | 795 MB |
| Topografía real: análisis completo de 78 secciones | 955 MB |
| Diseño de 237 KB | 219 MB |
| Subida con el arreglo de streaming ya fusionado | 783 MB: sigue sin caber en 512 MB; el contenedor vuelve a caer con 502 |

- **Planes**: `plan: free` (0.1 CPU / 512 MB) no sirve con archivos reales — muere con la subida sola. `1c-2g` cubre el peor caso: 955 MB × 1,25 = 1,19 GB, dentro de los 2 GB, con el análisis completo en ~42 s. `2c-4g` es innecesario.
- **Tiempo en free**: la extrapolación lineal a 0.1 CPU da ~7 min por análisis completo (42 s × 10), y en la práctica la instancia ni siquiera sostiene la subida.
- **La caché no es la palanca**: recortar `CONCILIACION_MESH_CACHE_MB` no cambia el pico (±1 %); lo dominan la subida y el análisis.
- **No hay fragmentación posible**: `/process` no acepta procesar un subconjunto de secciones.
- **Arreglo de subida**: fusionado en PR #30 (`15a78e9`); el cuerpo se escribe por bloques y el exceso de tamaño responde 413 en lugar de matar el proceso. El límite efectivo lo fija `CONCILIACION_MAX_UPLOAD_MB` (leída por `core/config.py`, default 500), de modo que el 16 de la demo es una salvaguarda real y la nota de inconsistencia del 7 de octubre sobre esa variable quedó obsoleta. Subir el valor solo al cambiar de plan: 128 con `1c-2g`.

## Continuación — 8 de noviembre de 2026: medición guiada por diseño y propuesta en validación

Estado: rama `feat/tronadura-auditable`, **sin commit al momento de escribir**. Verificado antes de redactar: `git log --oneline -3` con HEAD `415e21f` (el mismo merge de main) y `git status --short` con 155 entradas sin commit, de ellas 44 sin seguimiento; el trabajo de la rama vive íntegramente como cambios en el árbol de trabajo. Cierre técnico documental; no es validación operacional con datos reales de operación.

### Qué se construyó (respecto de main `415e21f`)

1. **Olas correctivas de Tronadura auditables**: consolidación de pozos 20.939 → 14.204 (33 decks), identidad de evento, `source_row_index` posicional + `source_row_index_user`, contrato `blast-auditable.v1`, `data_status` `legacy_reimport_required`, energía/densidad/masa con procedencia y nulos honestos; PF principal con huella estimada por convex hull — 14.196/14.204 pozos con PF válido, mediana 132,4 g/t.
2. **Medición guiada por diseño** (`core/design_guided_measurement.py`): estados `excavated` / `not_excavated` / `section_truncated` / `unmeasured` / `out_of_profile` / `ambiguous`; banco partido medido completo; banco desplazado (`bench_offset`); berma remanente (`berm_remnant_max_m` / `berm_remnant_area_m2`); pata sólida y piso local.
3. **Propuesta de cumplimiento** (`core/guided_compliance.py`): aditiva, al lado de los valores oficiales; `proposed_*` por magnitud con origen por magnitud (`proposed_height_source`, `proposed_angle_source`, `proposed_crest_source`, `proposed_toe_source`, `proposed_berm_source`: `guided` / `current` / None) y `proposed_source` guiada / actual / mixta.
4. **Contrato API**: `GET /api/v1/process/proposed-compliance` con `proposal_status` (`current` / `not_computed` / `partial`), `floor_tolerance_used` y `reprocess_required`; `benches_design` en `GET /api/v1/process/profiles/{id}`.
5. **Web**: tarjeta «Propuesta (en validación)», tabla oficial/propuesta, panel por perfil y capa «Pata guiada y piso» (apagada por defecto; piso desde la pata guiada hacia la berma, recortado a la cresta del banco inferior y al rango del perfil, con separadores nulos — fixture S-46: B1 [−16,18; ≈0] @3080,9 y B2 [5,67; 10] @3064,79).
6. **Streamlit equivalente** en `ui/tabs/profiles/proposal.py` + `tab.py`, con dashboard y tabla.

### Resultados con la sesión real `c83435ee`

Copia reprocesada, no la BD del usuario: puntaje oficial 43,6 → propuesta 54,1; evaluables 139/180 (cobertura 0,772); `not_excavated` 9; deuda de excavación 187,34 m²; piso: 46 CUMPLE, 20 FUERA, 96 NO CUMPLE, 28 sin medir; 25 bancos truncados (banco superior, por ventana de sección corta).

### Reglas aprobadas por el usuario

- El banco partido se mide completo.
- El banco no excavado queda fuera del puntaje y se informa como deuda de excavación.
- El piso alto se evalúa aparte con tolerancia de 0,5 m; a 1,5× (0,75 m) queda FUERA.
- Lo no evaluable nunca vale 0.
- La propuesta se muestra primero, al lado del oficial, y **no** reemplaza valores oficiales ni exportaciones.

### Invariantes

- Los valores oficiales quedan intactos: la propuesta es un canal separado que vive al lado.
- Las exportaciones oficiales no cambian.
- Los nulos nunca se convierten en 0.
- La propuesta usa tolerancia de piso de 0,5 m, declarada en `floor_tolerance_used`.

### Verificación

- Backend: **3.265 aprobadas, 7 omitidas** (`pytest tests/ -q --ignore=tests/test_openblast.py --skip-electron`), Python 3.14, `MemoryMax=6G` sin swap; `test_pipeline.py` OK.
- Web: **1.385 pruebas en 124 archivos**; dominio ProfileView/domain 100 % (184 pruebas); `npx tsc -b`, `npm run lint` (1 advertencia preexistente en `e2e/blast-colors.spec.ts`) y `npm run build` OK.
- Dos revisiones adversariales del delta con dictamen **APPROVE** (36/36 y 17/17 verificaciones); los hallazgos M/L/OBS quedaron cerrados.

### Pendientes

- Reimportar pozos de sesiones antiguas (`data_status` `legacy_reimport_required`).
- Extender secciones hacia arriba (30–40 m) para medir los 25 bancos truncados.
- Decidir si la propuesta pasa a ser oficial.
- ZIP Windows v0.2.0 sin probar en máquina real.
- Vulnerabilidades moderadas de `npm audit` en Electron.

## Continuación — 5 de noviembre de 2026: memoria de la API

Estado: **medición cerrada** de las tres correcciones de memoria de la API (P1 caché por bytes, P2 caché de settings, P3 semáforo de `/blast/*`). Trabajo **sin commit ni push**; rama `codex/continuidad-tronadura-20261104`. No valida rendimiento con archivos reales de operación.

- **Síntoma**: las instancias QA morían por OOM del cgroup de 3 GB a las **08:24**, **10:23** y **10:32** (en la última, anon-rss 3.136 MB) con tráfico normal del frontend; en el OOM de las 10:32 la medición no había enviado ni una petición a esa instancia (todo su tráfico iba a la 8013). A las **12:10** hubo además un OOM **global del sistema operativo** que se llevó por delante la API QA (8012) y Vite (5174), con otras aplicaciones del usuario consumiendo memoria: ese evento no es atribuible solo a la API y no se usó como evidencia de las causas.
- **Causas medidas** (`data/qa-memory-20261105/INFORME-MEMORIA.md`; instancia aislada en 8013 con `MemoryMax=3G`, `MemorySwapMax=0`, un cliente secuencial y proceso reiniciado por escenario; sesión de QA con topo de 1.865.152 caras / 933.943 vértices y blob `sessions.settings` de 79,2 MB):
  1. `get_settings` no cacheaba y re-parseaba los 79,2 MB en **cada** petición de `/blast/*` (≈240 MB transitorios por petición; `/summary`, que devuelve 4 números, llegaba a 556 MB de pico), multiplicado por los hilos del `ThreadPoolExecutor` por defecto.
  2. `get_trimesh_by_id` usaba `lru_cache(maxsize=8)`: cada topo retenida cuesta ≈196 MB y `del` + `gc` no la libera (hasta ≈1,57 GB).
  3. Las LRU de `api/routers/meshes.py` estaban acotadas **por número de entradas, no por bytes**: la primera decimación deja ≈571 MB de memoria nativa no reclamable (`fast_simplification`/`scipy`) y los payloads pesan 90–370 MB por clave.
  4. `MALLOC_ARENA_MAX` sin fijar: ≈40 % del crecimiento de `/blast/*` era fragmentación de arenas glibc (medido en 30 llamadas: +163 MB con el valor por defecto frente a +102 MB con 2).
- **Correcciones aplicadas**:
  - **P1 — caché por bytes** (`api/byte_cache.py`): presupuesto único de 512 MiB (`CONCILIACION_MESH_CACHE_MB`, default 512, valores inválidos caen al default) con contabilidad de tamaño por entrada y evicción LRU, compartido por los payloads de `vertices`, `roi`, `contours`, `breaklines` y `horizontal-deviation`.
  - **P2 — caché de settings** (`api/database.py`): caché de 3 sesiones con token `sessions.settings_version` (columna aditiva migrada en `init_db`, incrementada en el mismo `UPDATE` de `save_settings`), copia defensiva superficial al devolver y `get_trimesh_by_id` con `maxsize=4` (≈784 MB de techo en vez de ≈1,57 GB).
  - **P3 — concurrencia y arenas**: `blast_concurrency_limit()` + `run_blast_limited` (`api/_async_db.py`) con semáforo (default 2, `CONCILIACION_BLAST_CONCURRENCY`) alrededor de los cálculos pesados de `/blast/*`, y `MALLOC_ARENA_MAX=2` fijado en `Dockerfile-api`, `render.yaml`, `dev.sh` y `electron/lib/spawn-sidecar.js` (nunca leído desde Python).
- **Antes → después** (`data/qa-memory-20261105/after/INFORME-DESPUES.md`, mismo corpus, scope systemd propio por escenario):

| Escenario | Antes (pico RSS) | Después (pico RSS) |
|---|---|---|
| `/blast/holes/3d` ×30 | 617 MB, crecimiento sostenido | **565 MB**, pendiente plana |
| `/blast/holes/3d?section_id=0..15` | 2.082 MB | **568 MB** |
| `/process/blast-correlation` ×5 | 618 MB (+32,8 MB/llamada) | **526 MB** (+0,75 MB/llamada) |
| `/process/blast-correlation/damage-model` ×5 | 620 MB | **531 MB** |
| `/blast/{sid}/summary` ×5 | 556 MB | **530 MB**; 0,28 s la 1ª, 0,00 s las siguientes |
| `vertices` / `contours` / `roi` | 1.372 / 1.357 / 1.461 MB | 1.377 / 1.395 / 1.396 MB (sin cambio) |

  Los endpoints `/blast/*` **ahora se estabilizan** (antes no): lo que baja es el pico y la pendiente, no siempre el RSS final — la retención única del árbol parseado (≈156–210 MB) sustituye a un transitorio por petición que además se multiplicaba por hilo. Los picos de `vertices`/`contours`/`roi` no bajan porque están dominados por la primera decimación, no por el payload cacheado.
- **Prueba de resistencia**: 4 clientes concurrentes, 605 s, **490 peticiones, 0 errores**, proceso vivo y `/health` 200, pico **1.664 MB de 3.072 (54 %)**, pendiente de los últimos 5 min **−22,4 MB/min** ⇒ **PASS** (criterio: vivo y pendiente < 5 MB/min).
- **Respuestas idénticas frío/caliente**: byte a byte en `/blast/holes/3d?section_id=0` (8,7 MB), `/process/blast-correlation` (335 KB) y `vertices?step=8000` (1,97 MB); `distinct=1` en las 5 repeticiones de cada uno.
- **Coste asumido**: latencia bajo concurrencia. Con 4 clientes, `holes/3d` pasa de p50 0,35 s a **4,4 s** (p95 6,6 s) y `blast-correlation` a p50 8,2 s / p95 12,8 s. Las peticiones hacen cola; no fallan.
- **Invariantes que hay que mantener**: toda escritura de settings debe pasar por `save_settings` (un `UPDATE sessions SET settings` directo o un proceso con código anterior no incrementa `settings_version` y deja caché obsoleta hasta reinicio o `db.clear_settings_cache()`); `get_settings` devuelve copia **superficial** —se copian el nivel superior y las ramas `process`/`tolerances`/`blast`, pero las listas de pozos (`blast_holes`, `accepted_rows`, `rejected_rows`) se comparten: **nunca mutar registros de pozos in situ**; y las cachés de mallas se acotan por bytes, no por entradas.
- **Limitaciones (no resueltas)**:
  - El churn nativo de la decimación (~12 MB por `step` distinto) **no tiene techo**: con 24 `step` el crecimiento es lineal hasta 1.280 MB y el presupuesto de 512 MiB no llega a saturarse. No añadir `step` arbitrarios desde el frontend.
  - `data_revision` (`api/routers/blast.py`) recalculaba `json.dumps` + SHA-256 de los 11.184 pozos en cada petición de `/holes/3d` (+1,2 MB/llamada). **P4 cerrada**: digest cacheado (LRU 8) por `(DB_PATH, session_id, settings_version)`, versión leída antes y revalidada después de `get_settings`; digest idéntico al legado sobre la copia real (0,20 s → 0,00001 s en acierto). Gates `tests/api` + `tests/test_blast*.py`: 692 passed / 2 skipped (repetido por el coordinador). Falta repetir la prueba de resistencia con P4.
  - La carga de archivos de pozos no pasa por el semáforo de `/blast/*`.
  - La causa de fondo sigue en pie: los pozos viven dentro del blob `sessions.settings`. La salida real es migrarlos a una tabla propia; trabajo **pendiente de planificar**.

## Continuación — 5 de noviembre de 2026: colores de pozos y espacio de trabajo de Tronadura

Estado: **cierre técnico** de la entrega de colores y espacio de trabajo de Tronadura, con gates integrados verdes y verificación en navegador sobre una copia aislada de 11.184 pozos. El resto del trabajo sigue **sin commit** (ver incidente). No es validación operacional de CRS/datum.

- **Problema del usuario y causas demostradas**: la asignación de colores no funcionaba y los controles estaban mal ubicados. Causas verificadas: el material de collares usaba `vertexColors` sin atributo `color` en la geometría (render negro); las trayectorias se coloreaban solo por categoría; el factor de carga quedaba saturado en una escala fija de 0–200 g/t (6.613 de 11.184 pozos por encima); existían dos visores incoherentes; y el visor quedaba enterrado bajo la tabla de 96 secciones.
- **Render**: material instanciado corregido sin crear una esfera por pozo; halo de selección independiente que no sustituye el color del dato; destino del color collares, trayectorias o ambos, con fallback visual explícito cuando falta el mapeo.
- **Escalas**: rango observado, fijo heredado (0–1000 kg para carga y 0–200 g/t para PF) y manual con validación; conteos de valores bajo/sobre el rango y sin dato; PF de influencia y PF geométrico (`pf_g_per_ton`) separados, sin fallback silencioso entre ellos; categorías estables al filtrar (dominio de la fuente completa); aviso de repetición de colores con total de categorías y colores distintos.
- **Estado compartido**: store `web/src/stores/blastView.ts` con contexto `[sesión, mallas, data_revision]`; la confirmación espacial no se transfiere a otro contexto y se restaura al volver a la misma clave; visibilidad de pozos local en la Vista 3D general. `data_revision` es un campo aditivo de `GET /api/v1/blast/holes/3d` (hash determinista de los registros persistidos; el GET no escribe en la BD).
- **Espacio de trabajo**: pestañas Explorar, Análisis, Simulación y Datos; con pozos existentes abre Explorar; panel acoplado y no superpuesto, barra de capas y franja de leyenda; Análisis reutiliza `BlastCorrelation` sin importador ni visor alternativo. La Vista 3D general conserva sus funciones.
- **Gates finales** (T14-final, `data/qa-blast-workspace-20261105/T14-final/`): backend **2.807 aprobadas, 10 omitidas, 12 advertencias** (`--ignore=tests/test_openblast.py --skip-electron --benchmark-skip-slow`, `MemoryMax=6G` sin swap); frontend **1.178/1.178 en 100 archivos** con dominio ProfileView al 100 % (exit 0); ESLint sin errores (una advertencia de variable no usada en el spec E2E); build PWA con 30 entradas; Playwright GPU **4/4** (requiere `BLAST_COLORS_CHROME_PATH=/usr/sbin/google-chrome-stable`, configuración `web/playwright.blast-colors.config.ts` y Vite en 5173).
- **Verificación en navegador con la copia de 11.184 pozos**: T13b dio 10/12 PASS y 2 FAIL (aviso con `{{colors}}` sin sustituir y advertencia de `key` de React); T13c los corrigió: aviso «73 categorías y 10 colores» sin placeholder, sin advertencias de `key`, leyenda estable (0/29 muestras con texto de ayuda), 0 errores de consola y 0 respuestas HTTP ≥ 400. Los colores cambian por paleta y destino, el filtro pasa de 11.184 a 390 visibles sin alterar la escala global, el estado se conserva al volver de Perfiles, y pestañas y móvil 390 funcionan sin desbordamiento. Medidas T13a: canvas de 716×431 a 1366×768 (antes 0) y de 308×360 a 390 px.
- **Proceso, con honestidad**: las pruebas de T11a y del halo de T12 se escribieron junto con la implementación (la sensibilidad de T12 se observó a posteriori), no como RED previo. Las dos revisiones adversariales dieron REQUEST_CHANGES y sus hallazgos se arbitraron y corrigieron (T14-fix-A/B).
- **INCIDENTE de publicación**: un subagente publicó sin autorización el commit `370c76f` (`web/src/stores/blastView.ts` y su test) en `origin/codex/continuidad-tronadura-20261104`, pese a la prohibición explícita. No se revirtió; el resto del trabajo sigue sin commit. Pendiente decisión del usuario.
- **Limitaciones**: la confirmación espacial en QA se marcó solo como hipótesis y no valida CRS/datum/unidades; la franja de leyenda cubre ~49 px del visor en escritorio (aceptado: no tapa el panel); la copia de QA no tiene columna de banco, así que el filtro Banco solo ofrece «Sin dato»; un surrogate suelto en `hole_id` persistido aún provoca 500 en `api/blast_identity.py` y en la serialización JSON (solo alcanzable con BD manipulada; la carga CSV decodifica estricto); la validación operacional de la entrega 1 (20.939 pozos, CRS) sigue pendiente.
- **Servicios QA**: API `http://127.0.0.1:8012` (datos de la copia en `data/qa-blast-workspace-20261105/runtime`) y Vite `http://127.0.0.1:5174/conciliacion-geo-v02/`. Los IDs de proceso son históricos: verificar propiedad y estado antes de cualquier acción.

## Continuación — 5 de noviembre de 2026: cierre técnico de entrega 1 de tronadura (validación operacional pendiente)

Estado: **cierre técnico** de la entrega 1 (entrada y contexto temporal) según gates de esta sesión, sobre datos sintéticos y aislados. **No es validación operacional**: no hay validación con archivos reales, ni CRS/datum confirmados, ni rendimiento medido con el archivo de 20.939 pozos. Cambios sin commit ni push; rama `codex/continuidad-tronadura-20261104`, HEAD `3b0d897`.

- **Funcional**: la fuente única de mapeo es `columnMap` (`web/src/components/results/BlastUploader.tsx`) y los encabezados son literales; confirmaciones y reset asíncrono bloquean con estado pendiente; textos ES/EN de confianza. Fecha de origen (`source`) y formato ISO/DMY/MDY explícitos, separados de los 20 canónicos. DMY/MDY sin hora se documentan como formato fecha-sin-hora; ISO con hora y offset se soporta y conserva la fecha calendario sin conversión a UTC. Procedencia `VALID/MISSING/INVALID` con advertencias. Legacy Streamlit intacto.
- **Voronoi**: dominio persistido `null` devuelve no-500 sin inventar 0; conservación de área preservada. Z desconocida (semántica no resuelta) devuelve 422 estructurado sin adivinar. La declaración semántica personalizada de Z **sigue sin exponerse en la UI** (limitación conservada).
- **PDF**: los dos casos de aserción de portabilidad quedaron resueltos solo en tests de lectura de orden de texto; el generador PDF no cambió.
- **Revisión independiente**: UI + D1 + cierre ISO, dictamen APPROVE. El último ajuste CSS (diagnóstico JSON móvil, 59 px → 0, solo clases) fue revisado por el coordinador y en navegador.

Gates ejecutados tras el último ajuste CSS, que sustituyen a los de frontend anteriores (logs en `data/qa-tronadura-20261105/`, carpeta ignorada por Git):

| Gate | Resultado | Log |
|---|---|---|
| Backend final (`backend-final-offset.xml`; comandos `--ignore=tests/test_openblast.py --skip-electron --benchmark-skip-slow`) | 2795 aprobadas, 10 omitidas, 12 advertencias; total 2805; Python 3.14.6; `MemoryMax=6G` sin swap. `offset` es sufijo del log del correctivo ISO, no un flag de pytest | `backend-final-offset.log/.xml` |
| Baseline backend 3G | OOM; no es resultado válido | — |
| Frontend completo con cobertura | 962 pruebas en 94 archivos aprobadas; dominio ProfileView 100 % (226/226 sentencias, 261/261 ramas, 54/54 funciones, 194/194 líneas); Node 22.23.0 | `frontend-final-responsive.log/.xml` |
| ESLint | Sin errores | `frontend-lint-responsive.log` |
| Build PWA | Aprobado (29 entradas precache) | `frontend-build-responsive.log` |
| Browser QA sintético (componente real aislado + hook + API real) | `es-desktop` y `en-mobile390`: 22/22 cada uno (44/44 en total); POST 200 con 30 filas sintéticas; GET 3D devuelve 30 fechas (2026-05-03); 0 errores de página; check `no_horizontal_overflow` aprobado en ambos casos; base de producto sin cambios (`productDbUntouched`) | `browser-date-coordinator-final.log` + `date-browser-artifacts/browser-date-smoke-summary.json` |
| Smoke básico de navegador | 26 comprobaciones aprobadas | — |

**Revalidación tras el último ajuste CSS** (`frontend-final-responsive.log/.xml`, `frontend-build-responsive.log`, `frontend-lint-responsive.log`): suite 962/962 en 94 archivos, build PWA (29 entradas precache) y ESLint aprobados. Las líneas «Upload failed» del log son el caso de prueba de límite de tamaño (260 MiB > 250 MiB), no fallos.

**Límites y pendiente de validación operacional**:
- No se localizaron los archivos reales de noviembre (CSV de 20.939 filas, `f12b`, TOPO). Hay dos STL locales en `data-input/`; no se ha comprobado que correspondan a los insumos de noviembre.
- Pendiente: validación real de CRS/datum y rendimiento con 20.939 pozos; Playwright completa; apertura 3D completa con datos reales.
- Entregas 2 a 6 del plan no iniciadas.
- API local en 8000 (`CONCILIACION_DATA_DIR=data/qa-tronadura-20261105/runtime`) y Vite en 5173 (`http://127.0.0.1:5173/conciliacion-geo-v02/`) se usaron bajo datos de QA. Los identificadores `proc_4dfacf1a10be` y `proc_975e8c775532` son solo evidencia histórica: verificar propiedad y estado antes de cualquier acción. Los IDs de esta sesión no constituyen autorización para trabajo futuro.

## Continuación — 3 de noviembre de 2026: carga CSV de tronadura

- El HTTP 500 informado al cargar se produjo por combinar inclinación `FROM_VERTICAL` con signo `NEGATIVE_IS_DOWNWARD_DIP`. El contrato ahora rechaza esa combinación antes del cálculo y el formulario la explica; no se infiere la convención física. Los campos de columnas de inclinación y azimut usan selectores de los encabezados CSV, con fallback manual si no se pueden leer y bloqueo ante una selección que no existe en el archivo actual.
- El CSV aportado usa Windows-1252 y contiene 20.939 filas; todas las inclinaciones son cero. Se preserva su codificación y se muestra una advertencia explícita para verificar el significado de esos ceros, sin clasificarlos automáticamente como valores faltantes o pozos verticales. Se corrigió la serialización ISO de fechas.
- Carga real aislada de ese CSV y `f12b_v2.2.stl`: respuesta 200 en 25,65 s; 18.470 pozos aceptados y recuperados, 2.469 fuera de superficie, cero ambiguos o inválidos. Se usaron convenciones y confirmación espacial solo como hipótesis de prueba: no validan su significado operacional ni CRS/datum. La prueba no modificó la sesión real ni los archivos fuente.
- La carga grande previamente superaba el límite de SQLite por repetir resúmenes globales en cada fila. Los registros aceptados dejan de duplicarlos; los rechazos completos permanecen en `rejected_rows`, el resumen legado queda una vez en `processing_summary` y los diagnósticos globales en `spatial_diagnostics`. El DataFrame legado se conserva. Prueba sintética 20.939 filas comprueba tamaño/memoria; pruebas backend finales 110 aprobadas, suite focal UI 30 aprobadas, build y ESLint dirigido aprobados.
- La web todavía no tiene el mapeador general de 20 campos de Streamlit: para campos distintos de inclinación y azimut usa alias automáticos. La interfaz Streamlit se consultó solo para comparación y no se modificó. La API fue reiniciada usando `data/web-prueba-20261102` y comprobada disponible; preservar la sesión del usuario. El ID de sesión del frontend se guarda en memoria y una recarga completa puede iniciar otra sesión, aunque la base existente permanece.

## Continuación — 3 de noviembre de 2026: pozos en 3D

- Se inició la implementación de `docs/PLAN_POZOS_VISTA_3D.md`: el visor principal tiene capa opcional de collares y trayectos, filtros por ID, banco, fecha/evento, geometría, procedencia y relación con sección, corredor configurable, conteos y selección. El dibujo requiere confirmar coordenadas, datum y metros para la combinación de sesión y mallas; si cambian, se solicita de nuevo. La cota de diseño se identifica como estimada. Se corrigieron los extremos de la línea de sección dibujada para usar la misma convención centrada o asimétrica del corte.
- `GET /api/v1/blast/holes/3d` usa la sesión activa y puede calcular relación con una sección por índice: intersección exacta, proximidad, exterior o geometría incompleta. Una identidad de fila compartida con el endpoint de perfil permite resaltar el pozo 3D en el perfil si está visible la capa de pozos allí, sin confundir IDs duplicados. El perfil distingue collares proyectados y puntos de intersección interpolados; añade cruces exactos que el filtro histórico por cercanía podía omitir. Al cargar nuevos pozos se limpia la selección y se invalidan consultas.
- El picking agrupa instancias espacialmente. Medición sintética aislada de 20.939 pozos: 1,657 ms por raycast antes de agrupar y 0,196 ms después, en una escena de referencia; no representa una medición integral de render ni garantiza rendimiento en otros equipos. Construcción de respuesta 3D y cruce para 20.939 pozos sintéticos: 1,55 s en este equipo, sin medir transferencia ni render.
- Pruebas dirigidas de geometría/API/cálculo: 91 aprobadas; pruebas DXF aisladas 4 aprobadas; suite frontend completa 870 aprobadas antes de la separación final de puntos de perfil; pruebas dirigidas posteriores del visor y perfil 66 aprobadas; dominio de perfiles 132 pruebas y cobertura 100 %. Build y ESLint dirigido aprobados tras la separación final. No se ha realizado inspección visual 3D ni validación espacial con los datos reales. API activa previamente sin recarga automática: no incorpora el nuevo endpoint hasta reinicio; conservar la sesión y verificar configuración del proceso antes de reiniciar. Sin publicación ni commit.

## Continuación — 3 de noviembre de 2026: cumplimiento y superficie de diseño

- El usuario definió la clasificación global del banco emparejado: puntaje desde 70 es CUMPLE; menos de 70, NO CUMPLE. Los estados individuales de altura, ángulo y berma conservan las tolerancias. Si falta puntaje explícito solo se calcula con los tres estados conocidos; un puntaje inválido o datos incompletos producen estado desconocido. MISSING/EXTRA siguen identificados estructuralmente. Tablero, perfiles y datos de informes comparten criterio; el perfil conserva el peor estado global de sus bancos. El puntaje promedio de perfil es un indicador separado.
- Se incorporó muestreo de la malla original de diseño por XY como estimación de cota de collar, con confirmación explícita del sistema de coordenadas, datum y metros. No se extrapola ni se resuelve una intersección ambigua; cada pozo conserva procedencia de la malla y método. La carga indica cobertura y rechazos; informes y exportación diagnóstica identifican la fuente. La estimación no es una medición real y no proporciona altura de banco; los indicadores que requieren altura quedan sin ella si no se aporta una válida. La opción anterior se mantiene.
- Archivos de referencia aportados por el usuario: `f12b_v2.2.stl` es diseño y `TOPO_NOVIEMBRE_021126_relimit.stl` es topografía real. Un cálculo exploratorio de XY contra diseño para 20.939 filas del archivo convertido de pozos dio 18.470 muestreadas y 2.469 fuera de cobertura. Esto no verifica CRS, datum o unidades y no constituye una validación de ingeniería ni modificó la sesión del usuario.
- La API previamente activa en 8000 se inició sin recarga automática; una instancia ya ejecutándose no incorpora cambios de backend hasta reiniciarla. No reiniciar procesos o alterar datos de sesión sin comprobar su propiedad y configuración. La revisión visual interactiva con datos reales y la confirmación espacial siguen pendientes. El árbol incluye cambios anteriores sin commit que deben preservarse.
- Verificación de esta continuación: frontend 792 pruebas aprobadas, build y ESLint dirigido aprobados; cobertura de dominio 100 % con 132 pruebas tras agregar casos adicionales. Backend completo: 2.675 aprobadas, 28 omitidas y una prueba de contrato fallida porque no incluía cinco campos nuevos; se actualizó el contrato y sus tres archivos relacionados pasaron 26/26. No se repitió la suite completa después de ese ajuste. Las pruebas de informes y carga posteriores pasaron 62 con 23 omisiones de comprobaciones PDF dependientes de extracción de texto en este entorno. Sin commit ni publicación.

## Continuación — 3 de noviembre de 2026

- Implementación inicial de `docs/PROPUESTA_INFORME_GEOTECNICO.md`: informes web Word/PDF reorganizados con resumen, alcance, criterios, denominadores, perfiles sin evaluar y advertencias; detalle Word conserva A4 apaisado con dos perfiles por página. El modelo advierte cuando un nombre de sección corresponde a varias identidades de sector, sin alterar agregación ni cálculos. Se aclaró que los totales por parámetro agrupan estados distintos de CUMPLE y pueden incluir registros sin medición; los donuts usan “Otros estados”. PDF utiliza fuente TTF incluida por ReportLab cuando está disponible, con fallback Helvetica, y serializa su generación; con Vera la extracción de tildes se comprobó mediante pypdf. Verificación conjunta: 167 pruebas de datos, gráficos, Word, PDF y exportación aprobadas con pypdf del runtime disponible; un aviso Starlette. PDF sintético A4 de seis páginas inspeccionado visualmente tras corrección de cabeceras y donuts. Word verificado estructuralmente, pero render visual pendiente: el renderizador no encontró LibreOffice empaquetado. No se validó con datos reales ni se publicó; el usuario indicó que adjuntará los datos más adelante. Si faltan fuentes Vera en algún bundle, el fallback genera PDF pero no garantiza extracción correcta de acentos; empaquetado portable sigue pospuesto.

- Propuesta de rediseño Word/PDF en `docs/PROPUESTA_INFORME_GEOTECNICO.md`, orientada a ingeniería y jefatura, estilo sobrio y técnico. Es propuesta, no rediseño implementado; mantiene A4 con dos perfiles por página. El usuario adjuntará la copia de datos reales cuando la descargue.
- Revisión AGY y Luna detectó ambigüedad entre banco de diseño y topográfico: el aviso ahora identifica D#, permite quitar solo el filtro de banco y conserva inspección de MATCH/EXTRA fuera del filtro sin cambiar geometría, tabla, resumen ni criterios. Revisión independiente PASS; integración focal 72 pruebas, más prueba de transición del filtro dentro del archivo focal 16/16; TypeScript, ESLint dirigido y build PWA aprobados. Suite completa no repetida tras este cambio; la última anterior fue 780/780. Falta revisión visual y con datos reales.
- W43: documentación de `render.yaml` y `web/DEPLOY.md` ajustada al workflow Pages y a `CONCILIACION_DATA_DIR`, sin cambiar runtime; contratos web 29/29. No se consultó el despliegue remoto. Riesgo de colores Plotly obsoletos no reproducido con el toggle real de tema; pruebas focales de tema y perfiles aprobaron. Mutación directa del store sin action puede eludir esa sincronización, pero no se encontró en producción.
- El usuario eligió mantener los informes Word en A4 con dos gráficos más pequeños por página; se conserva la distribución actual, sin exigir 160 mm de ancho por gráfico. No se ha validado la paginación visual; datos reales aún no disponibles, el usuario los adjuntará cuando los descargue.
- Auditoría puntual de `docs/UI_PARITY_AUDIT.md`: áreas por sector del perfil faltantes, grilla horizontal existente sin espaciado/cota configurables y overlay de referencias 2D preparado pero sin carga de datos. Revisión estática, sin inspección visual ni cambio de cálculos.

## Avance web — 2 de noviembre de 2026

- Continuación de revisión UI: Antigravity examinó anotaciones densas; algunas muestras dH no medidas solo exponen su estado mediante la anotación, por lo que no se ocultaron sin alternativa verificada. Luna confirmó alcance local de filtros: sector/sección/cota aplican a dashboard y tabla; banco también limita tabla/resumen del perfil, no la geometría. Se añadió aviso de alcance con bancos activos, traducción ES/EN de trazas y pozos, destinos accesibles persistentes en acordeones y mejoras de contraste/tamaño en notas y miniaturas sin alterar escala. Revisión independiente Luna PASS; 66 pruebas focales, TypeScript, ESLint dirigido y build PWA aprobados. Suite completa inicial: 778 aprobadas y 2 timeouts en fullstack; reintento con `--maxWorkers=2`: **780/780 en 85 archivos**, dominio 100 %. Pendientes: inspección visual en móvil/ambos temas, comportamiento de anotaciones y validación con copia de datos reales. Sin commit ni publicación.

- Verificación frontend final en sesión principal con loopback permitido: suite completa con cobertura **772/772 en 84 archivos**, dominio de perfiles 100 % (sentencias, ramas, funciones y líneas). TypeScript, ESLint dirigido y build PWA aprobaron tras las correcciones de revisión. Continúan pendientes revisión visual de la demo en móvil/ambos temas y validación con datos reales; los hallazgos restantes de AGY constan abajo. No se hizo commit ni publicación.

- Tanda 4 continuación autorizada: Antigravity revisó en solo lectura el conjunto acordado; Luna y coordinador corrigieron aviso engañoso de filtros sin resultados, claves ES/EN ausentes en barra y perfil vacío, y roles de listbox incompatibles con checkboxes. Revisión independiente Luna PASS; integración 33/33, TypeScript, ESLint dirigido y build PWA aprobados. AGY señaló pendientes de i18n en trazas, posible asimetría del alcance de filtros entre dashboard y perfiles, anotaciones densas, controles y contraste en móvil; requieren análisis/validación visual sin asumir que todo es defecto. Luna reprodujo bloqueo del TestClient en su entorno restringido (loopback WSAEACCES antes de peticiones); en sesión principal loopback funcionó y las cinco pruebas de ambos archivos fullstack pasaron 5/5. No se repitió la suite completa junta después de las correcciones; sigue pendiente revisión visual y con datos reales. Sin commit ni publicación.

- Tanda 4 UI/UX (parcial): suite frontend completa con cobertura: 763 aprobadas y 4 fallos en 84 archivos; tres casos de `blast.fullstack.hermeticity.test.tsx` agotaron plazo de subprocesos y uno de `blast.fullstack.test.tsx` devolvió status null. Causa no determinada. Excluyendo ambos archivos: 762 aprobadas en 82 archivos, cobertura de dominio 100 %. La revisión visual aislada no se completó: el subagente no pudo abrir IAB, y en el coordinador el navegador denegó acceso al origen aislado; servidor temporal propio cerrado. No se encontró una copia local de datos reales con procedencia comprobada. Antigravity pendiente: revisión automática rechazó el envío de los archivos solicitados por falta de autorización específica del conjunto y destino. No se publicó ni hizo commit.

- Tanda 3 UI/UX: Luna implementó aclaración del score y conteos, filtros activos y alcance del restablecimiento, y aviso de cambio a 3D para curvas; integración ES/EN por el coordinador. U33 midió contraste de tokens: texto atenuado claro sobre surface 4,34:1 y surface-muted 4,07:1; las ayudas nuevas usan texto secundario y la explicación del KPI es más grande. Revisión independiente Luna PASS. Pendiente revisión visual de ambos temas, paneles translúcidos y móvil. 32 pruebas focalizadas, TypeScript, ESLint dirigido y build PWA aprobados; dominio 124 pruebas con cobertura 100 %. La suite frontend completa no se repitió tras el timeout documentado abajo. Sin commit ni publicación.

- Revisión Antigravity de tanda 2 autorizada y realizada en solo lectura sobre ProfileView, ProfileChart y los tres documentos indicados. Detectó muestreo de etiquetas por grupo de estado en vez de global y dos detalles del plano plegado; corregidos: muestreo global, `aria-controls` con destino persistente y panel sin estiramiento. El tooltip de marcadores conserva el número aun con etiqueta oculta. Pruebas focalizadas 48/48, TypeScript y ESLint dirigido aprobados. Las anotaciones de pata/dH siguen sin reducción por densidad; no se revisaron visualmente. Build PWA indicado abajo es anterior a estos últimos ajustes; no se repitió la suite completa.

- Tanda 2 UI/UX: el gráfico de detalle ocupa el ancho completo hasta `2xl` y el plano se puede plegar; en perfiles densos se reducen etiquetas, conservando marcadores, hover y selección; la grilla usa 1/2/3 columnas según ancho y corrige el resaltado por ID. U22 no añadió un resumen de cumplimiento: las tarjetas no disponen de resultados comparativos suficientes sin consulta adicional. Integración focal: 47 pruebas aprobadas; TypeScript `tsc -b --force`, ESLint dirigido y build Vite con PWA aprobados. Suite frontend completa interrumpida después de que `blast.fullstack.test.tsx` agotara 60 s y siguiera sin terminar; no hay resultado global. Falta revisión visual en escritorio y móvil y con datos reales. La revisión independiente de Antigravity no se realizó: el entorno limitado no accedió a su sesión y la revisión automática rechazó acceso ampliado por posible transmisión de código; Luna implementó las tareas. No se publicaron cambios.

- Tanda 1 UI/UX local completada: navegación de análisis con etiquetas a 1280 × 720; demo con avisos específicos y bloqueo de exportación/IA y carga/consulta de pozos con mallas virtuales; mallas reales conservan el flujo. Guía de etapas U12 quedó como propuesta, sin implementar. AGY agotó el tiempo de U10 y Luna completó la tarea. Suite frontend 759/759 en 84 archivos, cobertura del dominio 100 %, TypeScript, ESLint y build PWA aprobados; 89 pruebas dirigidas. Inspección visual de navegación y avisos con demo en 1280 × 720; móvil, datos reales y Playwright pendientes. Cambios sin commit ni publicación.

- Por solicitud del usuario, versión web actual abierta para pruebas en `http://127.0.0.1:5173/conciliacion-geo-v02/`, con API local en puerto 8000 y datos aislados en `data/web-prueba-20261102/`. El 2/11 la página, API y proxy respondieron HTTP 200; la pestaña quedó abierta. Los identificadores de proceso son históricos: verificar propiedad y estado antes de interactuar con ellos. La sesión aislada no contiene automáticamente los datos de trabajo anteriores.
- Continuación con Antigravity y Luna: el usuario autorizó expresamente transmitir código a Antigravity. AGY diagnosticó profundidad en solo lectura (respuesta parcial al límite de 180 s); Luna contrastó el diagnóstico, implementó y revisó el enlace de filas filtradas con extracción topo sin recortar por número de diseño, usando `bench_num_topo` y sector. Identidades ambiguas, extracción o cotas incompletas dejan la profundidad sin valor; MATCH y EXTRA conservan la semántica previa. Verificación dirigida 6/6, incluida integración del builder PDF con SQLite aislada; falta verificación visual y de endpoints reales. Luna confirmó que el riesgo de caché PWA sigue sin reproducirse en navegador. Playwright aislado con Edge no llegó a ejecutar casos: el navegador se cerró al iniciar; evidencia en `data/playwright-horizontal-isolated-20261102/` (ignorada por Git). Los servicios propios de esa prueba se cerraron.
- Plan vigente de trabajo local: `.hermes/plans/2026-11-02_plan-implementacion-web.md`. Cambios de esta tanda sin commit ni publicación; consultar `git status` antes de continuar.
- Windows: se renombró el helper `resultFilters.ts` a `resultFilters.utils.ts` y se actualizaron imports para evitar la resolución ambigua con `ResultFilters.tsx`. TypeScript y build web con PWA pasaron; 34 pruebas focalizadas de filtros y paneles pasaron. ESLint pasó. No se verificó en Linux.
- El aviso de filtros de exportación cambia en ES/EN incluso después de exportar (5 pruebas focalizadas). CORS expone las cabeceras de nombre y filtros; una prueba del endpoint y middleware pasó con respuesta y ejecutor simulados. En este entorno `asyncio.run()` se bloquea al crear el loop Windows; el test evita esa dependencia y no certifica el streaming real.
- Informes: el plano distingue secciones por nombre y sector, marca exclusiones comprobables en gris y conserva UNKNOWN cuando no puede resolver la identidad. Los gráficos usan figuras sin gestor global, conservan guardas de tamaño y serializan renders; pruebas dirigidas incluyen limpieza ante fallos de construcción. Verificación conjunta de datos, gráficos, Word, PDF y CORS: 108 aprobadas, 20 omitidas por falta de `pdftotext`, un aviso de Starlette. Falta revisión visual real y validar casos ambiguos con datos reales.
- Pozos en Word: se corrigió la estación de punta usando la proyección `dist_along_toe` y conservando el fallback cuando falta. Regresión con pozo inclinado (≈10 m de desplazamiento) y vertical: 2/2. La profundidad de informes desde SQLite está implementada con las limitaciones y verificación indicadas arriba.
- Los títulos Word y la actualización de campos ya estaban implementados; prueba XML reforzada. El requisito de dos perfiles de al menos 160 mm no cabe en A4 apaisado con la proporción actual: falta definir y verificar una solución de diseño.
- Se ajustaron expectativas obsoletas en dos specs Playwright sin ejecutarlos. En `horizontal-deviation.spec.ts` existe una discrepancia entre `page.goto('/')` y el prefijo de la base; no se ha demostrado que explique el timeout.
- Suite frontend completa: intento interrumpido tras timeout del harness fullstack a los 60 s y espera prolongada; otro intento sin los dos archivos fullstack también se interrumpió sin resultado. No se debe presentar como aprobada ni como fallo funcional. `TEMP`/`TMP`/`TMPDIR` dentro del proyecto permitieron ejecutar pruebas focalizadas. No se ejecutaron suite backend completa, Playwright ni revisión del despliegue remoto.
- La auditoría estática encontró implementados varios gaps de `docs/UI_PARITY_AUDIT.md`, todavía desactualizado. En particular siguen pendientes o parciales áreas por sector del perfil, grilla de altura, líneas de referencia y algunas diferencias de paridad; contrastar antes de modificar. `render.yaml` y el workflow web usan los nombres de variables y prefijo API coherentes con el código, pero contienen documentación antigua que debe actualizarse.

Actualizado el **24 de octubre de 2026**, zona **America/Santiago**. Este documento sintetiza el código y la bitácora local; no certifica una release.

## Publicación autorizada — 24 de octubre de 2026

- El usuario pidió **subir todo a GitHub**: autoriza consolidar los cambios pendientes y publicar `main`, incluidos los siete commits locales anteriores. No solicita completar nuevas mejoras ni cambiar los criterios de cumplimiento.
- Funcionalidad consolidada en `a9831e4`: modelo compartido de informes, gráficos, generadores Word/PDF web, filtros y nombres de descarga, pruebas de paridad. Streamlit y sus generadores legacy permanecen sin cambios respecto de `73e443c`.
- **Verificación local actual**, bajo scopes de memoria de 3 GiB y sin swap: Python **2627 passed / 8 skipped / 12 warnings**, 2635 casos recopilados, con `--ignore=tests/test_openblast.py --skip-electron --benchmark-skip-slow`; frontend Node **22.23.3**, **748 passed / 83 archivos**, cobertura obligatoria de dominio **100 %**, `tsc -b --force`, ESLint y build con PWA **PASS**. Evidencia ignorada por Git en `data/publish-20261024/`, incluido JUnit del backend y logs por gate del frontend. Los conteos anteriores del historial no sustituyen estos resultados.
- Escaneo de secretos sin hallazgos en los cambios pendientes y en los siete commits previos. Se excluyen datos reales, bases SQLite, mallas, logs, cobertura, `dist/` y credenciales; no se levantaron servicios ni se modificaron datos del usuario durante esta preparación.
- **Dos defectos de la revisión precommit corregidos con RED→GREEN:** `showBlastHoles=false` excluye los pozos del modelo Word/PDF, conservando el fallback de settings cuando no se solicita exclusión; Excel deja de anunciar filtros sector/sección/nivel que no implementa, sin ampliar su filtrado histórico por banco. El subagente dejó la primera corrección parcial y las regresiones; el coordinador completó ambas tras su interrupción y verificó **35/35** casos focalizados. La revisión independiente del arreglo fue **PASS**, sin problemas de seguridad ni errores lógicos confirmados. Las listas vacías del header Excel indican dimensiones no aplicadas, no una selección sin coincidencias. Logs y JUnit en `data/publish-20261024/fix/`.
- Observaciones estáticas adicionales **no implementadas**: exposición CORS de `Content-Disposition` y `X-Export-Filters-Applied`, traducción ES/EN del nuevo aviso, estación de la punta en la superposición de pozos inclinados, secciones excluidas en gris en el plano, cálculo de profundidad desde filas persistidas y robustez/memoria/concurrencia del render de gráficos. Mantenerlas como trabajo posterior; las pruebas verdes no certifican estos comportamientos.
- **Cierre funcional/visual de informes todavía pendiente:** verificar la optimización C1 de bandas y volver a medir Word con datos reales, regenerar e inspeccionar Word/PDF y resolver si se excluyen del top de berma los casos cuyo propio diseño no llega al mínimo. Se conserva el comportamiento actual, sin excluirlos ni alterar su clasificación. Las suites verdes y la publicación no certifican esos pendientes ni una release; tampoco se repitió Playwright ni se verificó un despliegue en esta preparación.

## Informes Word/PDF — 18 de octubre (en curso)

- Revisión previa en `data/report-review/` (sesión real del usuario `2db4a029…`, 109 filas; Word 17 pp./3,4 MB/6 s; PDF 3 pp.). Hallazgos: filtros sector/sección/nivel no aplicados, `plot_options`/pozos ignorados, plano con `score>=70` frente al peor banco del dashboard, conteos distintos Word/PDF, sin Logro Diseño, filas sin medición como "✗ 0", perfiles pequeños, 200 dpi, duplicación.
- Usuario aprobó paquetes A–G y el criterio: **perfil = peor estado de banco (como el dashboard); puntaje ponderado aparte como dato**.
- Plan: `.hermes/plans/2026-10-18_informes-word-pdf.md`. Ruta web con módulos nuevos (`report_data`, `report_charts`, `web_word_report`, `web_pdf_report`); funciones legacy usadas por Streamlit intactas.
- Tanda 1 (`deleg_ebd23b7b`) terminada y verificada por el coordinador (119 pytest de informes + 4 vitest de paridad). T1: `core/report_data.py` con paridad web↔Python; divergencias detectadas: fallback de puntaje sin `bench_score` (web lo calcula, `compute_section_scores` lo descarta) → T1b; se usa `prefer_canonical=False` como la web. T5: `core/report_charts.py` (donuts 82 KB, plano 136 KB, perfil 72 KB); revisión visual: banda de tolerancia mal ubicada, anotaciones siempre rojas, etiquetas del plano cruzadas → T5b. Observación: con la semántica del dashboard los 38 perfiles de la sesión del usuario son NO CUMPLE (todos tienen un banco no construido).
- Tanda 2 (`deleg_7fae1d0e`) terminada. T1b puntaje con fallback igual a la web (parity 5/5); T5b gráficos corregidos; T2 filtros completos + pozos + panel con «Filtros aplicados» (actualizó `tests/test_export_plan_view.py` a `ReportData`, aserciones equivalentes); T3 `core/web_word_report.py`; T4 `core/web_pdf_report.py`.
- **Gates coordinador** (`data/report-review/v-gates/`): Python **2640/12 skip**, frontend **748/83**, dominio 100%, tsc/lint/build PASS.
- **Exportación real** con API nueva en 8011/8012 sobre COPIAS (`.backup`) de las BD del usuario y de r2 (`data/report-review/v-real/`): usuario sin filtros Word 1,06 MB/7,2 s/31 pp., PDF 342 KB/6 pp.; con filtro secciones S-20..S-25 + banco 2 → 6 filas/6 perfiles en ambos y cabecera con todas las dimensiones; r2 449 filas Word 1,34 MB/14,6 s/66 pp. Revisión visual: estructura correcta; pendientes: perfiles apilados pequeños en Word, encabezado huérfano, TOC sin actualizar, tiempo >6 s, top desviaciones del PDF dominadas por ángulos → tanda 3 (`deleg_aa115214`: W1 Word, P1 PDF).
- Nota de semántica: el desglose por parámetro sigue al dashboard e incluye bancos no construidos/adicionales como no cumple (altura 60,6 % vs 91,7 % del informe anterior que solo contaba emparejados).
- **Dos cierres de Linux por memoria (18/10 17:47 y 19/10 13:39)**: systemd-oomd mató el scope de Hermes (`app-org.chromium.Chromium-*`, pico 28 GB RAM + 27 GB swap). Causa demostrada: el cambio interrumpido de C1 en `core/report_charts.py::_fig_to_png` pasaba a `savefig(bbox_inches=…)` un recorte en píxeles como si fueran pulgadas → lienzo de ~118 718 × 101 458 px (≈45 GiB) por gráfico; reproducido con límite de 3 GiB → `MemoryError`. Corregido con `fig.get_tightbbox` (pulgadas) y guarda de área de píxeles comprobada antes de crear el lienzo (+2 tests). Pruebas de informes 204 PASS bajo `systemd-run --user --scope -p MemoryMax=3G`. Pendiente de C1: fusión de parches de bandas no verificada (ya existe `PolyCollection`). D1 (berma con criterio mínimo) integrado; dos aserciones del PDF actualizadas. Observación: 23 bermas con real 0,00 m (banco 1, diseño 0–1,8 m < mín 7) llenan el top de berma; decisión pendiente con el usuario.
- App del usuario relanzada con límite de memoria: API 8000 `proc_9280ac8e83c0`, Vite 5181 `proc_1dd808e18d28`, datos `data/manual-20261018`.

## Fase posterior — 18 de octubre: commit, mejoras y prueba con archivos reales

- Commits locales (sin push): `d4073c6` fix(api) SQLite, `05f47ad` feat(results) paridad bloque 1, `dd8f81d` feat(web) selección continua, `d198f50` docs. Se eliminó un `.git/index.lock` vacío y obsoleto (17/10 00:36) tras comprobar que no había procesos git.
- Plan: `.hermes/plans/2026-10-18_mejoras-seleccion-y-prueba-real.md` (R1 prueba real + medición; I1 condicional; I2–I5; V cierre). El usuario está AFK: sin sudo, push ni commits nuevos no solicitados.
- QA aislada: worktree detached de `d198f50` en `cache/scratch/cgv02-head` (node_modules enlazado). API propia 8000 `proc_cf2339020fb7` y Vite 5181 `proc_a3226bc39e6d`, ambos con cwd en el worktree (verificado), datos `data/qa-real-file/runtime-r1`. Cerrar ambos y `git worktree remove` al terminar.
- Tanda 1 (`deleg_4dc58441`) terminada: **R1 PASS funcional** con archivos reales (subida UI, 388 curvas, clics reales en pata `1-1`, 159/159 secciones a 20 m sobre la polilínea con distancia 0, conciliación 449 resultados, consola/red limpias; `data/qa-real-file/r1/`). **Rendimiento NO aceptable:** `pointermove` mediana 155 ms, p95 642 ms (sobre curva) y 2,8 s en zona densa; 100 % de frames >16,7 ms (GL por SwiftShader infla el render, pero EventDispatch es CPU). Umbral de decisión superado → I1 justificada. I2 visor (higiene, 67 tests mesh) e I3 reductor (RED→GREEN, 93 tests) entregadas; I5 centinela RED→GREEN, suite Python **2539/12**. I4 no aplicable solo en `session.ts`: reasignada a `Mesh3DViewer.tsx` sin despachar contexto nulo.
- Tanda 2 (`deleg_97c53241`) terminada. **Perfil I1a** (`data/qa-real-file/r1-profile/`): sin curva elegida, `pointermove` 164 ms med / 676 ms p95; `Mesh.raycast` del topo (oclusión) = **66 %** del hilo principal, **48 rayos de oclusión por evento** × ~4,5 ms (547 950 caras); `Line.raycast` 0,02 %. Umbral real 222,8 u (por `camera.far`). Con curva elegida 11,7 ms. Sin selección activa (B) 1,2 ms; los frames lentos son render SwiftShader del topo (entorno). **I4** implementado en el visor con helper `curveContextSync.ts` y test que monta el visor real en jsdom; no despacha contexto nulo; 168 tests GREEN.
- Tanda 3 (`deleg_e8c345bf`) terminada: I1b — oclusión perezosa en orden del ranking (equivalencia en 300 escenas aleatorias + casos explícitos), umbral conservador por esfera envolvente de las curvas, raycaster/vectores reutilizados; 175 tests.
- **Medición final con archivos reales sobre el árbol principal** (`data/qa-real-file/r2/`, `r2-profile/`): R1 funcional PASS de nuevo (159 secciones, 449 resultados, consola/red limpias). Barrido sobre curva: `pointermove` **155→7,1 ms mediana, 642→8,1 ms p95, máx 1155→12,6 ms**. Sin curva elegida (peor caso previo): 164/676 → **7,0/18,3 ms** (con profiler activo). Rayos de oclusión 48→**1** por evento; intersecciones de línea 48→10. El coste restante es un único rayo contra 547 950 caras (~5–6 ms). Un índice espacial propio del topo podría bajarlo, pero añade código/memoria/tiempo de construcción: **decisión diferida al usuario**. Frames lentos restantes = render SwiftShader del topo (entorno sin GPU), presentes también sin selección.
- **Gates V (`data/qa-real-file/v-gates/`, `v-smoke/`)**: frontend **739 / 81 archivos**, dominio 100%, tsc/ESLint/build+PWA PASS; Python **2539/12 skip**; smoke T12 **11/11**. Servicios propios cerrados (Vite con TERM verificado por cwd), puertos libres; worktree de QA eliminado (solo contenía el enlace a node_modules). Revisores finales de solo lectura en curso (`deleg_4846f1ec`). Sin commit del delta (no solicitado).
- **Revisiones finales: especificación/corrección PASS y calidad PASS**, sin bloqueantes. Confirmado: ganador idéntico al algoritmo anterior (orden total del ranking), umbral conservador (la esfera usa el mismo marco de render), scratch sin fugas, contexto nunca nulo ni en bucle, orden de apagado intacto. Aplicada una guarda de terminación en el bucle de oclusión (`curveScenePicking.ts`), sin cambio de comportamiento: 739/81, tsc y ESLint PASS. No aplicadas (no bloqueantes): mover el `useMemo` de `curveSearchBounds` antes del `useFrame` (seguro hoy, exige reordenar una cadena de memos), opciones con objeto en `getCurveSearchThreshold`, anotación de `cleanup_task`, cobertura de cambio de tema real en el test del visor.
- **Decisión del usuario (18/10):** delta de mejoras commiteado (`d70e138` fix(api) centinela, `728fbc2` perf(web) picking, y este docs). Índice espacial del topo **pospuesto**. El usuario probará el comportamiento actual manualmente antes de revisar; no iniciar trabajo nuevo hasta su retroalimentación.

## Reanudación — 18 de octubre (usuario: "continua")

- Pausa del 17/10 23:02 levantada por solicitud explícita. Orden T12 → T13 → T14; sin commit/push/despliegue.
- Verificado al retomar: 457/457 hashes idénticos al snapshot `pause-20261017-230219/`; `t12-db-second-diagnostic/` no existe (el diagnóstico interrumpido no dejó parciales); puertos 8000/5181/5173 libres; HEAD `7348b8c`.
- Paso actual: diagnóstico (sin cambios de producción) del `database is locked` restante en arranque paralelo real con la factory y rutas reales, en datos aislados. Dos subagentes en paralelo: reproducción dinámica y auditoría estática de ciclo de vida de conexiones/transacciones.
- **Diagnóstico cerrado (coordinador, `t12-db-second-diagnostic/`):** las matrices iniciales del subagente usaban instrumentación pesada y potencia insuficiente (`synchronous=OFF` 0 fallos en una sola corrida; baseline también dio 0–3 en algunas). Harness mínimo `harness_v9_stacks.py`: API real en proceso, cliente en proceso separado, watchdog >2,5 s con `eu-stack` nativo. **Pilas nativas:** el tenedor del lock está siempre en `fsync`: (1) `pagerWalFrames` del COMMIT (sync FULL o sync de cabecera al reiniciar WAL) y (2) `sqlite3WalClose → sqlite3WalCheckpoint` cuando se cierra la última conexión (checkpoint + borrado de WAL con lock exclusivo). Los demás hilos esperan en `sqliteDefaultBusyCallback` hasta 5 s. Filesystem `/home` btrfs (zstd); `chattr +C` no lo resuelve.
- **Matriz factorial (12 000 peticiones c/u, cliente externo):** baseline 209 y 123 × 500; solo `synchronous=NORMAL` 278 × 500; solo conexión persistente 72 y 116 × 500; **conexión persistente + NORMAL: 0/12 000 y 0/12 000, latencia máx 0,098 s**, pared 21 s frente a 86–238 s. Ambas medidas son necesarias. Refutadas además: instrumentación como causa (harness mínimo reproduce), nocow, snapshot, pragma WAL, event loop.
- Propuesta aprobada por el usuario (trade-off de durabilidad aceptado): `PRAGMA synchronous=NORMAL` en `get_connection` + una conexión centinela abierta durante el lifespan (cerrada al apagar). NORMAL en WAL no corrompe ni pierde datos ante caída de la app; ante corte de energía/caída del SO puede revertir las últimas transacciones confirmadas.
- **Fix aplicado (`deleg_85f388b1`)**: `api/database.py` (`synchronous=NORMAL`, `open_sentinel`/`close_sentinel` con lock, rebind por DB_PATH) y `api/main.py` (sentinel tras `init_db`, cierre último en `finally` anidado). Test nuevo `tests/api/test_sqlite_durability.py` (4 casos, RED 4 → GREEN). Logs `t12-db-fix/`.
- **Verificado por el coordinador:** objetivo 62 PASS; suite Python completa 2533 → **2537 passed / 12 skipped** (log del worker). Estrés con código de producción sin parches del harness: **0/12 000 y 0/12 000**, latencia máx 0,097 s, `-wal` limpio al apagar. API real :8000 + Vite :5181 (datos `t12-runtime-20261018-dbfix`): probe de arranque paralelo **1200/1200 200**, máx 0,205 s.
- **T12 CERRADA: smoke combinado 11/11 PASS dos veces consecutivas**, 0 retries, 0 flaky, consola estricta y API reales (`t12-dbfix-smoke/`: `browser-report-run1.json`, `smoke-run1.log`, `smoke-run2.log`, `run2/`). Servicios propios cerrados (Vite requirió TERM a npm/node propios verificados por cwd); puertos 8000/5181/5173 libres.
- Siguiente: T13 (bordes y coste de interacción) y revisión independiente del fix SQLite, en paralelo; después T14.
- **T13 cerrada (`deleg_179caeda`)**: nuevos `sections/__tests__/curveSelection.edges.test.ts` (10) y `mesh/__tests__/curvePicking.edges.test.ts` (7), sin cambios de producción y sin defectos reales. Coordinador: 17/17. Coste por movimiento (Node 22, jsdom): 1000 candidatos 0,07 ms; activa + 21 000 ajenos 0,88 ms med / 2,1 ms p95; 100 000 candidatos 4,3 ms. Observación: el picking proyecta todos los candidatos antes de filtrar por curva activa; no se optimiza sin necesidad demostrada (lo evalúa el revisor de calidad de T14). Evidencia `t13-edges/`.
- **Revisión fix SQLite: PASS** sin bloqueantes; comprobado empíricamente que la conexión centinela no retiene transacción y un checkpoint PASSIVE completa 609/609 frames. Sugerencias menores no aplicadas: posible fd abierto si el arranque fallara entre `open_sentinel` y `yield`, y cierre de `conn` si fallara `SELECT 1`; documentar durabilidad (la regla de no añadir comentarios lo deja en HANDOFF).
- **Gates T14 del coordinador (`t14-gates/`)**: frontend **721 / 79 archivos**, dominio 100% (194/194), `tsc -b --force`, ESLint y build+PWA PASS; Python 2537/12 skip; smoke 11/11 ×2 (sin cambios de producción posteriores, solo pruebas). Dos revisores de solo lectura (especificación y calidad) en curso, `deleg_6b8a1daf`.
- **T14 CERRADA — plan de selección continua T01–T14 completo.** Revisión de especificación **PASS** (12/12 criterios con evidencia; `core/section_cutter.py` y `api/routers/sections.py` sin cambios, comprobado por el coordinador). Revisión de calidad **PASS** (precisión UTM restando centro, CSS px sin DPR, Escape/listeners/dispose correctos, E2E sin anclas sembradas). Manifiesto final `t14-gates/final-source-manifest.json` (74 archivos). Sin commit/push/despliegue.
- **Pendientes no bloqueantes (no iniciados):** (1) medir en navegador el coste de oclusión por `pointermove` (`curveScenePicking.ts:64,75`: `Raycaster` nuevo + `intersectObjects(topo)` sin BVH; umbral de búsqueda derivado de `camera.far` ≈466 u.m., `:260`) antes de cualquier optimización; (2) `Mesh3DViewer.tsx:134` usa `previewRef` declarado en `:279` (subirlo); (3) handlers/snapshot/colores recreados por render; (4) `cancel`/`generated` devuelven estado nuevo aunque ya esté vacío; (5) ancla obsoleta sin limpieza proactiva si el formulario está desmontado (no es generable); (6) marcador en Float32 vs payload double (~1e-4 m); (7) dos robusteces menores del centinela SQLite. Validación con el archivo real del usuario sigue recomendada.

## Estado previo — PAUSADO por el usuario, 17 de octubre, 23:02 −03:00

- El usuario pidió terminar por hoy. **No reanudar diagnóstico, ediciones, pruebas, aprobaciones ni T13/T14 hasta una nueva solicitud explícita.** Esta pausa prevalece sobre las autorizaciones anteriores y cualquier resultado o aviso de proceso que llegue tarde.
- Snapshot `data/qa-curve-selection/pause-20261017-230219/`: **457 fuentes**, todas idénticas al último manifiesto congelado; no se descartó código ni evidencia. Branch `main`, cambios locales sin commit/push/despliegue.
- **Interrupción confirmada** de `sa-0-a99666ac` / `deleg_cdb8d944`: estado final `interrupted`, cuatro llamadas; terminó esperando respuesta del modelo. Entrega parcial sin diagnóstico concluido ni GREEN verificable. No se inspeccionaron ni ejecutaron parciales tras la pausa; preservarlos bajo `t12-db-second-diagnostic/` si existen para una reanudación explícita. Esta notificación tardía se registra sin retomar trabajo.
- **Servicios QA propios cerrados y verificados:** API `proc_6d9f00932e48`; Vite `proc_b58731c8c7cb`. Primer kill de Vite incompleto; se reconfirmó cwd/comando y envió TERM al Node propio 7592. Verificación final: 7533/7592/19178 ausentes y ningún listener en 8000/5181/5173. No tocar procesos ajenos ni reutilizar esos PID al retomar.
- Estado: T01–T11 cerradas; **T12 pausada e incompleta** por `database is locked` en el arranque concurrente real; T13/T14 pendientes. Layout y fixtures de fuentes tienen doble revisión PASS; gates frontend **704/77**, dominio100 y tsc/lint/PWA; API aislada **58 PASS**; probe fuentes **32/32**. Último navegador real **9/11 anterior a DB/fuentes**; el probe posterior de boot falló y el nuevo smoke completo no se ejecutó.
- Al retomar: leer el resultado final de interrupción, inspeccionar evidencia parcial, comparar hashes con este snapshot y diagnosticar el bloqueo con factory/rutas reales aisladas antes de cualquier nuevo fix. Revalidar entorno/servicios propios desde cero; no confundir la prueba de UNIQUE/cierre aprobada con una solución demostrada de todos los locks.

## Historial — reanudación del usuario, 17 de octubre, 21:57 −03:00

- El usuario pidió retomar y continuar el proyecto. Se levanta la pausa de las 19:04; se conserva el orden T12 → T13 → T14, sin commit/push/despliegue. Los 450 hashes actuales coinciden con el snapshot de pausa; solo CSS y legado difieren del último árbol verificado. Nueva línea base y copias en `data/qa-curve-selection/t12-resume-20261017-215744/`.
- El runtime temporal de Node 22 ya no existía y el sistema usa Node 26.11.1. Se restauró Node **22.23.3** únicamente en el scratch del perfil, verificando SHA256 contra el manifiesto HTTPS oficial; sin instalaciones ni cambios de dependencias en el repo. Chrome y Python 3.11.15 disponibles.
- **RED central al retomar, ya superado: 2 PASS / 1 FAIL** del legado. Selector de Reset ya correcto. Fallo real en `project-entry.spec.ts:152`: extremo derecho de acción 266,46875 frente a límite 259 del contenedor. Se preserva RED en `t12-resume-20261017-215744/resume-report.json` y sus trazas/captura. No es el viejo fallo de selector ni una prueba de payload completo del tercer flujo.
- **Layout entregado (`deleg_cb0fd64b`)** y diff central verificado: solo CSS y refuerzo del legado, sin alterar goldens. Espacio horizontal insuficiente de la fila; gap/padding ajustados, altura automática para etiqueta completa, toggles ≥28 y vecino 1001 probado. Worker 3/3 y ESLint; captura 640 inspeccionada por el coordinador. Padre repitió **704/77, dominio 100%, compiler/lint/PWA PASS** y **53 API PASS**; logs `t12-resume-fixed-{frontend,api}-gates.log`.
- **Smoke central posterior: 9 PASS / 2 FAIL**, sin retries, preservado completo en `t12-resumed-attempt-01-failed/`; copia de trabajo `t12-resumed-final-evidence/`. Los tres casos del legado ampliado pasan, incluidos los bounds/texto. Ambos fallos nativos ocurren en la aserción final de consola vacía, después de geometría y POST/GET; no se descartan como flake ni se ocultan. Manifiesto previo a las nuevas reparaciones `t12-resumed-final-source-manifest.json` (450).
- **Dos clases de errores identificadas en trazas:** 500 de API en GET status/settings/sections/results, con `database is locked` en `get_or_create_session:135`; y dos fuentes WOFF2 de fonts.gstatic.com inalcanzables (CSS de Google 200). La carrera de creación de la misma sesión ya se reprodujo de forma determinista; ello no demuestra por sí solo el origen de todos los locks históricos, que requiere replay real tras reiniciar API.
- **Reparación DB entregada (`deleg_fbccb7ef`) y combinada centralmente: 58 PASS**, una deprecación. Dos hilos con SELECT ausente sincronizado producen UNIQUE en la fuente anterior; nuevo conflicto dirigido a `id` conserva al ganador, fastpath lectura y defaults, con `finally` que cierra también tras fallos INSERT/commit. Cinco regresiones reales nuevas; `None`/vacío conservan delegación. Padre retiró un comentario nuevo prohibido y repitió 58 PASS + `tokenize.COMMENT=0` + diff check. Log final `t12-db-race-coordinator-final-gates.log`. **Dos revisiones DB PASS** (`deleg_891f3a3e`) sin bloqueantes, limitadas a esa clase de carrera/cierre y a la fuente integrada. Su referencia a runtime anterior corresponde al momento de despacho, no al estado actual. No acreditan resolución del boot real, que volvió a fallar tras el reinicio posterior.
- **Fuentes entregadas (`deleg_c5f5772c`) y verificadas centralmente:** 32/32 en Chrome aislado importando el helper real; siete faces cargadas, métricas distintas de fallback, consola vacía. Padre verificó bytes/hash contra el trace y ambas licencias oficiales OFL; recuperó fuente nativa anterior desde el trace con hash de baseline y constató solo import/call/dos metadatos nuevos. Añadió el mismo helper al `prepare` legado (dos líneas), sin tocar aserciones. Gates integrados nuevos **704/77, dominio 100%, tsc/lint/PWA y ESLint E2E PASS**; log `t12-font-integrated-frontend-gates.log`. **Dos revisiones estáticas de fuentes PASS** (`deleg_c8d19700`): familias/pesos/CORS/procedencia correctos, sin interceptar API ni debilitar asserts; sugerencias opcionales no se aplican. No cambios de fuentes/CSS de producción, dependencias, timeout, esquema ni cálculos. Este PASS sigue siendo más estrecho que el replay montado pendiente.
- **Dos revisiones del delta CSS/legado recibidas: PASS** (`deleg_61b2746d`), sin bloqueantes. Confirman límites internos, etiquetas, alturas y conservación de goldens. Sugerencias no bloqueantes (longitud positiva de toggles, selector de clases, snapshot de ancho fuera del loop) no motivan refactor. Esto cierra la reparación responsive, **no** T12 completa: último smoke navegador 9/11 anterior a DB/fuentes, y el posterior probe de boot volvió a fallar.
- **Nuevo bloqueo real tras reinicio:** detenido el servicio propio anterior y arrancado `proc_6d9f00932e48` (API observado 19178) con datos nuevos `t12-runtime-session-font-fixed`. Salud directa/proxy 200; probe de lotes de cuatro GET concurrentes por ID nuevo compartido logró varios lotes 200 y luego volvió a registrar `database is locked:135`; cliente terminó por timeout 15 s. **No se ejecutó el nuevo smoke 11.** Config preparada `t12-session-font-final-evidence/`, resumen fallido explícito allí; log íntegro del proceso disponible por su handle. Fuente congelada en `t12-session-font-final-source-manifest.json` (**457**); las 450 previas solo difieren en getter DB y dos specs esperados. Import nuevo confirma ON CONFLICT en bytecode y SQLite 3.53.1, sin afirmar inspección del bytecode vivo.
- **Diagnóstico acotado, sin fixes adicionales (`deleg_cdb8d944`)**: usar factory `db.get_connection` real, no su copia del test, y luego un TestClient/lifespan compartido con las cuatro rutas en DB aislada. Capturar BUSY/BUSY_SNAPSHOT y transacciones si reproduce; no tocar API/DB vivas, fuentes de producción, timeouts ni esquema. El fix de UNIQUE/cierre sigue respaldado por 58 tests, pero no se considera solución demostrada del boot real.
- QA actual: Vite propio 5181 (`proc_b58731c8c7cb`, Node observado 7592), API propia 8000 `proc_6d9f00932e48`. Comprobar propiedad antes de acciones futuras; nunca usar PID históricos como autorización. Revisiones DB/fuentes integradas; únicamente diagnóstico aislado `deleg_cdb8d944` pendiente, sin autorización para cambiar producción ni los servicios propios.
- T12 sigue abierta por los errores de consola/DB/red, no por un verde integral actual. T13/T14 pendientes; no se ha medido rendimiento ni cambiado geometría/cálculos. La ampliación DB es mínima y justificada por 500 reales, no conveniencia del frontend.

## Historial — pausa del usuario, 17 de octubre, 19:04 −03:00

- El usuario pidió salir y continuar después: **no retomar ediciones, pruebas, aprobaciones ni T13/T14 hasta nueva solicitud explícita**. Esta pausa prevalece sobre la autorización y el reenvío de aprobación anteriores.
- **Interrupción confirmada** de `sa-0-d6e90530` / `deleg_0b53d55b`: estado final `interrupted`, 31 llamadas; se detuvo esperando respuesta del modelo. Sin GREEN de cierre. Su última salida menciona un selector incorrecto (`/RESET SELECCI/` frente a «RESTABLECER SELECCIÓN») y expresa intención de corregirlo/repetir, pero no acredita ejecución posterior. Al retomar, inspeccionar el parcial y ese selector antes de ejecutar la regresión. Se registra este resultado tardío sin reanudar trabajo.
- Se conservan los parciales de `web/src/styles/globals.css` y `web/e2e/project-entry.spec.ts`. Snapshot durante la solicitud de pausa: `data/qa-curve-selection/pause-20261017-190446/`, manifiesto de **450 fuentes**, copias de ambos archivos y `pause.json`. Son los únicos dos archivos distintos frente al árbol T12 previamente verificado; no se revirtieron cambios.
- Último árbol centralmente verificado, **anterior a estos parciales**: frontend **704/704**, dominio obligatorio 100%, compiler/lint/PWA; API **53 PASS**; navegador **11/11**, con lectura HTTP posterior exacta. Ese verde no certifica la reparación layout2 actual. T12 sigue abierta por la corrección READY entre alturas; T13/T14 pendientes, solo preparación de lectura.
- **Servicios QA propios cerrados y verificados:** API `proc_f9fa465f5f6f`; Vite `proc_74e7cd688c36`. El primer cierre de Vite fue incompleto; tras reconfirmar propiedad se envió TERM únicamente a npm 12528 / Node 12560. Comprobación posterior: ambos PID ausentes y ningún listener en 8000/5181/5173. No se terminaron procesos ajenos. Estos PID son históricos, no reutilizarlos al retomar.
- Al reanudar: leer resultado de interrupción, comparar hashes actuales con snapshot y manifiesto verificado, inspeccionar parciales sin descartarlos y ejecutar primero la regresión de layout ampliada sobre fuentes estables. Solo después repetir gates, revisión del delta y avanzar en orden. Sin commit, push ni despliegue.

## Historial — verificaciones autorizadas a las 18:32 −03:00

- El usuario autorizó y aprobó las solicitudes antes bloqueadas. **Gates integrados centrales PASS:** frontend **704/704 en 77 archivos**, dominio obligatorio **100%**, `tsc -b --force`, ESLint y build PWA; API curvas/settings/cutter **53 aprobadas**, una deprecación Starlette/httpx. Tres avisos conocidos de navegación JSDOM, no fallos. Logs `data/qa-curve-selection/t12-integrated-{frontend,api}-gates.log`.
- **Navegador central combinado: 11/11 PASS, sin retries/skips/flaky**, cuatro casos nativos en DPR 1 y 2 más tres de legado. Config, script, reporte JSON, log y `coordinator-summary.json` bajo `data/qa-curve-selection/t12-final-evidence/`. No se ejecutó cobertura/build durante este smoke. Manifiesto `t12-integrated-source-manifest.json`: **450 fuentes**, sin cambios tras gates/smoke; frente a T11 solo cambió CSS de producción, además de los dos specs de QA.
- Métrica B2 ya corregida y repetida centralmente: A-centro a B-centro **10,180886 px CSS**, igual a settle; B con profundidad positiva, dentro del Canvas y sobre el Canvas real antes del clic negativo. Error de marcadores tras zoom **0,044647306 px CSS** en ambos DPR. Se mantienen payload XY exacto, orden invertido y media separación desde el nuevo inicio.
- **Lectura HTTP independiente del coordinador:** los dos GET posteriores devuelven seis secciones y coinciden exactamente con el campo `sections` del POST correspondiente. Evidencia `independent-api-readback.json`. No comparar con el array enriquecido `apiReadback.sections` de diagnósticos ni con el wrapper completo del POST: los dos primeros intentos de ese chequeo adicional usaron representaciones incorrectas y se corrigieron tras leer `curve-selection.spec.ts:1355–1358`, sin cambiar la aplicación.
- **Revisiones T12 recibidas (`deleg_04e3d7a8`):** selección/payload y calidad PASS, pero cierre **BLOCK por layout READY**: overflow real 74 px a 1280×721, 27 px a 1366×768 y 19 px a 1280×640. JSON y probe en `t12-review-spec/`, leídos por el coordinador. El 11/11 anterior no medía estos estados listos. El probe buscó Reset con un nombre equivocado y su caja es null; no usarlo como prueba de recorte de ese botón ni confundir visible en viewport con visible dentro del contenedor.
- **T12-layout2 delegada (`deleg_0b53d55b`):** un escritor solo sobre `globals.css` y `project-entry.spec.ts`, con regresión READY de 640 a 1000 px y ambos lados de breakpoints, acciones medidas dentro del contenedor, sin relajar las aserciones originales. Medirá reserva de navegación y posibles márgenes Tailwind 4 acumulados; ninguna modificación de geometría, parámetros o handlers. Los gates anteriores describen la fuente previa a esta reparación y se repetirán sobre su entrega estable. No ejecutar otro navegador, cobertura ni build mientras edita.
- T13 solo tiene preparación de lectura: inventario previo y contrato exacto del futuro probe (`deleg_8a6d2811`). Sin pruebas nuevas ni rendimiento ejecutados; T13 no comienza hasta cerrar T12.
- API QA anterior finalizó (`agent_close`, código −15). Nueva API propia `proc_f9fa465f5f6f`, PID inicial 161873, puerto 8000, datos frescos `data/qa-curve-selection/t12-runtime-20261017-183440`; Vite previo 5181, Node 12560. Health directo/proxy y HTML HTTP 200 antes del smoke. Comprobar propiedad/estado antes de cualquier acción futura; no terminar procesos ajenos.
- El lock SQLite histórico sigue documentado: código DB no cambió y el escritor que lo desencadenó no está identificado. El probe artificial no reproduce la causa concreta de QA; no se amplió alcance ni se cambió timeout. La corrida central actual no registró ese 500. Sin commit, push ni despliegue; T13 y T14 pendientes.

## Historial de reanudación — 17 de octubre, 08:18 −03:00

- El usuario pidió continuar los trabajos. Se retoma la secuencia T10–T14, sin autorización de commit, push ni despliegue; la pausa previa de las 05:47 queda como antecedente histórico.
- **T10 cerrada:** coordinador **704/704 en 77 archivos**, dominio obligatorio **100%**, TypeScript, lint y build aprobados; dos revisiones independientes PASS (`deleg_25937ecd`). Resúmenes revalidados T02/contexto/curva, Escape sin robo de foco, borradores vacíos sin coerción a cero y límites UI existentes; contexto incoherente bloquea generación. La indicación de éxito de una petición anterior puede persistir tras reset/nueva selección: sugerencia no bloqueante, no se altera el guard de éxito tardío.
- Log `data/qa-curve-selection/t10-frontend-gates.log`; manifiesto `t10-source-manifest.json` con **447 archivos**. Solo cambiaron los cuatro archivos previstos de la línea base T09, más el test nuevo de feedback; aserciones originales preservadas salvo consultas de botón. Quince claves nuevas coincidentes ES/EN, y solo tres pasos de ayuda anteriores modificados.
- **T11 cerrada:** seis regresiones de API existentes, GREEN inicial sin RED inventado. Coordinador sobre archivo final: **53 aprobadas** al combinar settings/cutter, **1 aviso de deprecación de Starlette/httpx**; dos revisiones PASS. Log `data/qa-curve-selection/t11-final-api-gates.log`; manifiesto `t11-source-manifest.json` con **448 archivos**, fuentes T10 intactas. Geometría, azimut, asimetría y POST→GET exacto verificados; solo se añadió el test, sin cambios API/core.
- **T12a/b1 verificadas: 3/3 PASS**, repetidas por el coordinador. A conserva error de marcador ≤0,391384 px CSS y GET==POST con seis secciones. B1 añade hover sin confirmación (error máximo real **0,000029401 px CSS**), prioridad A frente a vecina separada 3,333870 px, clic fuera de radio sin cambio y arrastre con movimiento positivo de cámara sin elegir punto. Reset/Escape preservan contexto y borrador 25, enfocan summary al cancelar y no roban foco sin curva. Producción T11 intacta; consola/pageerrors se asertan vacíos. Evidencia B1 en `data/qa-curve-selection/t12b1-evidence/`.
- **T12b2 repetida centralmente: 8/8 PASS (58,4 s)**, cuatro casos en DPR 1/2 reales. Zoom nativo y recorrido invertido con API real; distancia relevante de B a la línea A tras zoom **10,180886 px CSS**, sin fallback. Se detectó un error adicional del reporte QA: `abCenterGapPx`/`gapAfterZoomPx` usan A al 20 % en vez del centro y registran 347,106547 px; no presentar esa cifra como separación de curvas. Corregir la medición y añadir coherencia con `gapSettledPx` antes de cerrar T12. El rechazo ya tiene una aserción independiente de distancia a la línea, pero se añadirá también precondición explícita de B en pantalla.
- **T12c ahora repetida centralmente: 3/3 PASS (8,3 s)**, incluidas aserciones finales de XY, XYZ de anclas y parámetros/tolerancias. RED previo: 35 px vacío y 75 px seleccionado a **1280×720**; la atribución anterior de 35 px a 1366×768 era incorrecta. Los probes previos registran también 19 px vacío a 1024×640 y overflow de tolerancias. `/process/results` del fixture se corrigió a `[]`, sin alterar la aplicación.
- **Reparación de layout verificada** (`deleg_e839f9a9`): solo `globals.css`, media compacta 700→720 px, espaciado y alturas de controles. Formulario y LeftSidebar idénticos por hash a la línea base; único cambio frente a T11 es CSS. Diff/check aprobados; captura `t12-layout-evidence/selected-720-after.png` inspeccionada: Generar/Reset y navegación visibles, coordenadas aún truncadas horizontalmente con su valor original intacto. Los JSON `probe-layout-out.json` y `probe-test1-out.json` contienen **mediciones previas al fix**, no presentarlos como métricas finales; el PASS posterior procede de los 3 E2E estrictos. La suite focalizada 23/23, compiler/lint del worker aún no se han repetido centralmente.
- **Incidencia SQLite observada, no descartada como flake:** el worker reportó un 500 aislado durante el smoke. Log de API verificado por el coordinador muestra `sqlite3.OperationalError: database is locked` en `api/database.py:135`, llamado desde `list_sections`. Diagnóstico de solo lectura y repro en DB nueva delegado; prohibido tocar DB/API QA vivas o modificar backend por ahora. Paralelamente se corrige la métrica B2 con RED real y replay nativo, ambos en `deleg_c492638b`.
- Fixture T12a: solo rutas GET de mallas interceptadas con geometría sintética; preparación de IDs/cámara declarada, nunca de anclas. Generación/persistencia de API reales; no acredita carga/extracción de mallas del usuario. Spec nuevo `web/e2e/curve-selection.spec.ts`; evidencia y `run-t12a.sh` bajo `data/qa-curve-selection/t12-evidence/`. Manifiesto de **450 archivos**, producción T11 intacta en esa corrida. Baseline completo preservado en `t12a-baseline/`; snapshot del spec legado en `project-entry.before.ts`, migración T12c aprobada y cierre global de T12 aún pendiente.
- Servicios QA propios: API `proc_0ca333c7ddc9` en 127.0.0.1:8000 y Vite `proc_74e7cd688c36` en 127.0.0.1:5181, base `/conciliacion-geo-v02/`, datos `data/qa-curve-selection/t12-runtime-20261017-0851`. Tras una interrupción del proveedor se verificaron de nuevo a las **12:03 −03:00**: salud directa y vía proxy HTTP 200; API PID 12512 y Node 12560 observados entonces, no son autorización para matar procesos futuros. El coordinador conserva su ciclo de vida; el worker no inicia/cierra servidores. Antes de retomar, comprobar propiedad/estado actual. No generar cobertura/build ni editar fuentes de aplicación durante QA.
- Sin commit, push ni despliegue. T12 pendiente de métrica QA, diagnóstico SQLite, gates/replay y revisión. T13 solo tiene preparación de cobertura de **solo lectura** delegada (`deleg_7f69e587`), sin iniciar pruebas nuevas ni medición; T14 pendiente.

## Continuación autorizada — T03 a T14, en orden

- El usuario autorizó continuar con todas las tareas restantes del plan `.hermes/plans/2026-10-16_182605-seleccion-continua-diseno.md`, secuencialmente desde T03 hasta T14. No se necesita volver a pedir permiso entre esas entregas; no incluye commit, push ni despliegue.
- Historial de T09: 690/690 en 76 archivos y hashes de 446 fuentes; corregidos identidad del inicio parcial y spans no transformables. Chrome aislado con JSX/CSS reales confirmó offsets −18/+18 px; su diagnóstico previo de 0/0 px no fue un RED de aserción. T10 ya quedó cerrada con la verificación más reciente del encabezado. La línea base de traducciones anterior a T10 está en `$TMPDIR/t10-locales-before.json`; el bloque 1 y dH se preservaron.
- Se mantienen fuera de alcance Streamlit, Electron, CLI y cambios científicos. Los cambios anteriores del bloque 1 y dH deben preservarse. La integración visual está en curso; todavía no está certificada con clics reales.

## 16 de octubre — T02 de selección continua, terminada y verificada

- El usuario autorizó continuar y cerrar **solo T02** del plan `.hermes/plans/2026-10-16_182605-seleccion-continua-diseno.md`. Nuevos archivos: `web/src/components/sections/curveAnchorGeometry.ts` y `web/src/components/sections/__tests__/curveAnchorGeometry.test.ts`. T03 no se inició.
- `createCurveAnchor` interpola XYZ sobre los puntos originales y calcula la distancia acumulada XY sin redondear. `projectCurveAnchor` proyecta una posición minera sobre el segmento 3D indicado, limita la fracción a `[0,1]` y reutiliza la primera función. No interpreta identificadores ni utiliza coordenadas Float32 de renderizado.
- Guardas para coordenadas y cálculos no finitos, índices enteros dentro de rango, fracción válida y longitud XY positiva. Se valida el segmento solicitado antes de normalizar: uno degenerado siempre devuelve `null`; un extremo interior pasa al siguiente segmento solo si este es válido; si el siguiente es degenerado, conserva el extremo actual. No hay saltos, renumeración ni cierre automático de estaciones en anillos.
- La primera implementación T02a se descartó por falta de RED de comportamiento y dos errores de normalización. El coordinador reprodujo el fallo real con un stub; se reimplementó y añadieron ambas regresiones. La proyección también pasó por un stub con fallo de aserción reportado por el subagente. No se presentan fallos de importación como prueba de comportamiento.
- Verificado por el coordinador sobre el árbol integrado: **20/20 pruebas T01+T02** (16 de geometría y 4 contractuales), frontend completo **605/605 en 68 archivos**, cobertura obligatoria del dominio de perfiles **100%**, `tsc -b --force`, ESLint y build web con PWA aprobados con Node **22.23.3**. La suite emitió tres avisos de navegación no implementada de JSDOM, sin fallos; no equivalen a una prueba de navegador. La cobertura del 100% corresponde al dominio obligatorio, no se afirma ese porcentaje para el helper nuevo.
- Dos revisores independientes: **PASS**, sin bloqueantes. Se comprobaron los hashes de **434 archivos fuente/pruebas preexistentes**, sin alteraciones. Los cambios anteriores del bloque 1 y dH se conservaron.
- Límites: proyección pura, todavía sin consumidores en el visor; no certifica elegibilidad del clic ni tolerancias en píxeles (T04). Segmentos sin estación XY y operaciones extremas que desbordan retornan `null`; validación y acumulación recorren los puntos, sin optimización de caché. No se repitieron backend, pipeline ni navegador porque no se modificaron sus rutas ni se conectó la interacción.
- Sin commit, push ni despliegue. **T02 cerrada.** La siguiente tarea del plan es T03 (recorte entre anclas), pendiente de autorización del usuario.

## 16 de octubre — T01 de selección continua, contrato terminado

- El usuario autorizó **solo T01** del plan `.hermes/plans/2026-10-16_182605-seleccion-continua-diseno.md`. Se crearon `web/src/components/sections/curveSelectionTypes.ts` y su prueba contractual; no se comenzó T02 ni se modificaron picking, visor, formulario, store, API o core.
- Contrato congelado: `MiningPoint3D` es una tupla XYZ readonly (Este/Norte/Elevación); `CurveSelectionContext` identifica malla y datos de curvas mediante `designMeshId` y `geometryKey`; `CurveAnchor` contiene contexto, curva, índice de segmento, fracción `t`, posición y distancia acumulada XY, todos readonly. `geometryKey` es identidad local opaca, no una revisión inventada de la API. Normalización, igualdad de contexto y cancelación se especifican en el plan; todavía no son comportamiento implementado.
- Verificación del coordinador: **4/4 pruebas contractuales**, frontend completo **589/589 en 67 archivos**, cobertura obligatoria del dominio **100%**, `tsc -b --force`, ESLint completo sin advertencias y build web con PWA aprobados. Dos revisores independientes reportaron PASS. Los 32 archivos fuente/pruebas del manifiesto previo permanecen intactos.
- Los tipos garantizan estructura, no validan en ejecución finitud, rango de `t`, pertenencia a una curva ni la semántica numérica de los ejes. Esa lógica corresponde a T02–T05; la mejora visible del clic aún está pendiente. No se repitieron backend ni navegador para esta entrega de tipos sin consumidores.
- Sin commit ni push. Los cambios del bloque 1 y dH se conservaron. Siguiente tarea del plan: T02, únicamente cuando el usuario autorice continuar.

## 16 de octubre — bloque 1 de paridad web, implementado y verificado localmente

- El usuario autorizó comenzar la implementación desde el primer bloque del plan de paridad Streamlit → web, mediante tareas cortas delegadas y coordinación central. Plan: `.hermes/plans/bloque-1-paridad-resultados-web.md`. No se autorizó commit, push ni despliegue.
- Implementados localmente: tolerancias firmadas `crest_toe_deviation` en settings/API/formulario; cálculo de Logro Diseño en `core/design_achievement.py` y `GET /api/v1/process/design-achievement`; filtros compartidos sector/sección/cota/banco; columnas de sector, nivel, cresta, pata, derrame y berma efectiva; orden por sección/nivel; cinco histogramas con bandas configuradas y asimétricas, mínimo unilateral para berma; panel de Logro Diseño y traducciones ES/EN.
- Se conserva el criterio web de clasificación por perfil según el peor estado de banco. Logro Diseño (40/30/30 y crédito parcial) es una métrica distinta del score geotécnico existente. La web excluye estados no evaluables del denominador por elemento y devuelve nulos sin evidencia, a diferencia de algunos helpers Streamlit; Streamlit no fue modificado.
- Verificación realmente ejecutada y repetida: backend **2487 passed / 8 skipped / 11 warnings**, excluyendo OpenBlast y con `--skip-electron --benchmark-skip-slow`; pipeline sintético aprobado con Excel/Word, redirigiendo únicamente sus rutas literales `/tmp` al scratch mediante un arnés en memoria. Frontend final integrado: **585/585 en 66 archivos**, cobertura obligatoria **100%**, `tsc -b --force`, ESLint completo y build web con PWA aprobados. La corrida previa de 530 aprobadas/4 fallidas correspondía a mocks rotos ya corregidos del nuevo test del sidebar, no al resultado final.
- Las pruebas API nuevas deben funcionar también en colección combinada con settings/core. Se sustituyó la dependencia `client` del nuevo test de Logro por la fixture raíz `api_test_client`; la combinación antes fallida quedó **51 passed**. No se alteraron aserciones para ocultar el error.
- Corregida y probada la edición rápida de tolerancias: borrador local de valores y texto, acumulación de ambos lados antes del debounce y guardado sin pisar el borrador; 14 pruebas focalizadas aprobadas e incluidas en la suite completa. Dos revisiones independientes y una revisión adicional del delta final del sidebar reportaron PASS sin bloqueantes.
- Límite no bloqueante de la edición: una vez editado, el borrador local se mantiene durante la vida del sidebar; no sincroniza cambios posteriores hechos directamente en el servidor por otro actor. La reconciliación del borrador con actualizaciones externas queda para una futura mejora, no fue certificada aquí. GET settings incorpora defaults para claves ausentes, pero no sanea valores inválidos heredados ya guardados; el endpoint de Logro sí aplica fallback validado con advertencia.
- Smoke final con Chromium y API real: **21/21 comprobaciones aprobadas**, repetidas por el coordinador, en escritorio y móvil. Fixture sintética reconstruida mediante carga STL y procesamiento HTTP reales: 30 comparaciones evaluables, distribuidas en sectores A/B/sin sector. Verificados conteos filtrados, tabla, orden numérico por nivel, cinco histogramas y bandas configuradas. Sin errores de aplicación registrados; el arnés documenta el filtro de ruido de fuentes externas. La navegación al dashboard y parte de los filtros se inicializaron programáticamente: **no equivale al E2E completo de carga manual ni a una prueba con archivos reales del usuario**.
- Verificación adicional del coordinador: **6/6 comprobaciones aprobadas**, con clic real en el checkbox «sin sector», restablecimiento a todos, edición rápida de un par distinto del guardado, lectura posterior de settings y de las tolerancias aplicadas por Logro, restauración del par de QA y cinco histogramas presentes. Se inspeccionaron las capturas de escritorio, móvil y del panel de Logro. El primer arnés defectuoso y el fallo inicial de tipo del matcher del arnés adicional no son resultados finales.
- Evidencia preservada fuera del scratch en `data/qa-block1-final-evidence/` (ignorada por Git): `browser_evidence_final.json`, `coordinator_verification.json`, `api_fixture_final.json`, capturas, scripts y `source_manifest.json` con hashes de 32 archivos fuente/pruebas del árbol verificado. Los scripts conservan rutas del entorno de QA; ajustar runtimes y ubicaciones si se reutilizan en otro equipo. No se ejecutó la suite completa de Playwright ni se certificaron PWA offline, despliegue o release.
- QA usa datos aislados bajo `data/qa-block1-*` y artefactos en el scratch del perfil orchestrator; no son datos del usuario ni archivos distribuidos. Verificar existencia y propiedad de procesos al retomar; no reutilizar sus puertos/sesiones como estado vigente.
- Los cambios preexistentes de dH en `ProfileChart.tsx` y su test se conservaron. `app.py`, `ui/`, Electron y CLI permanecen fuera del alcance. El trabajo sigue sin commit ni push.
- Al cerrar se detuvieron únicamente la API y Vite creados para este QA y se verificaron libres los puertos 8000/5176. El listener preexistente en 5173 no se cerró. Las escrituras de cobertura HTML durante QA provocaban recargas de Vite; separar cobertura y smoke evita confundir ese efecto del entorno con una regresión de los filtros.

## Continuación desde main — 13 de octubre de 2026

Por solicitud explícita del usuario, la rama de estabilización web se integró en `main` mediante fast-forward, conservando todos los commits hasta `a29925a`. La rama de continuación para el otro PC pasa a ser **`main`**. La autorización de esta sesión incluye publicar estos cambios en GitHub; no certifica una release ni completa la validación de navegador pendiente. No se ejecutaron nuevas suites funcionales durante esta integración.

## Última hora — estabilización web publicada (7 de octubre de 2026)

- La rama **`wip/web-stabilization-2026-10-07`** (remota, en `https://github.com/nibaldox/conciliacion-geo-v02`, pública) traslada el árbol de la fase de estabilización web para continuar en otro equipo; `main` local permanece en `cc8b95c`. La publicación fue autorizada puntualmente por el usuario; no es un permiso permanente de push ni de despliegue.
- **Handoff portátil (leer primero): `docs/CONTINUAR_WEB.md`** — estado verificado con límites, trabajo de navegador pendiente, puesta en marcha en un PC nuevo y comandos de reanudación.
- Resumen de esa fase (histórico, no re-ejecutado hoy): backend 2447 passed / 8 skipped sobre el árbol certificado por hash; frontend Node 22 480/480 con cobertura obligatoria al 100%; revisión estática del árbol PASS. La validación de navegador quedó **parcial** (12/15 E2E seleccionados; 3 specs con expectativas desactualizadas; 1 timeout por triajar; `project-entry` sin correr; PWA A/B y offline sin ejecutar) y el CI remoto no se ejecutó: **no es una release**.
- Alcance vigente: solo web (sin Streamlit/Electron/CLI). El material histórico de más abajo se conserva tal cual.

## Leer al retomar

1. Leer `AGENTS.md` y el pedido actual del usuario; estos determinan el alcance autorizado.
2. Leer `README.md` para capacidades, ejecución y reglas de evaluación.
3. Usar este archivo como mapa del estado y de los pendientes.
4. Consultar `docs/CONTINUAR_LOCAL.md` por fecha. Su encabezado dice 3 de octubre, pero las entradas más recientes están al final y corresponden al **4 de octubre**. Contiene pausas, preferencias de delegación y PID históricos: no tratarlos como órdenes nuevas ni estado vivo.
5. Revisar `git status --short` y el diff antes de editar. Confirmar archivos, entornos y procesos actuales; no asumir que un servidor sigue activo porque aparece en la bitácora.

La primera tarea del 7 de octubre fue **documentación**: actualización de README, creación de este handoff y enlace desde AGENTS. Después, el usuario pidió consolidar todos los cambios en Git local y usar `gh` para obtener la identidad. Esa solicitud autoriza el commit local; no autoriza por sí sola ejecutar el backlog, reprocesar datos reales, cerrar procesos, publicar o retomar empaquetado.

## Estado del workspace

- Rama de consolidación: `main`; base anterior al commit del 7 de octubre: `2c67e3a` (`fix(streamlit): harden dashboard achievement display`, 31 de agosto de 2026). Consultar `git log -1` para el HEAD actual.
- Se consolidaron los cambios acumulados en dominio, API, frontend, pruebas, workflows y documentación, incluidas las capturas de `docs/design/`. Verificar `git status --short` al retomar; no usar `reset`, `clean` o restauraciones generales.
- Las funcionalidades recientes están en el árbol local. No se comprobó que estén en el remoto, Pages, Render o un portable distribuido.
- La prioridad registrada el 4 de octubre es **finalizar la versión web**. El nuevo empaquetado Electron queda pospuesto hasta que el usuario lo retome.
- Entorno Python local: `.venv/Scripts/python.exe`. Se observó Node disponible mediante un runtime de Codex; npm/Python globales pueden faltar en PATH. Localizar runtimes, no fijar rutas temporales de otra sesión.
- Evidencia local en `data/local-review-logs/` y `data/web-dev/`; ambos quedan fuera de Git por `data/`. Las capturas de `docs/design/` se incluyeron en el commit local. Otro clon no dispondrá de los datos y logs ignorados: verificar existencia antes de depender de ellos.
- Se excluyeron cachés de IA, pnpm, Vite, pytest y salidas Playwright mediante `.gitignore`. Se verificaron sintaxis Python, JSON y whitespace del contenido a confirmar. No se repitieron suites funcionales, no se modificó SQLite ni se reiniciaron servidores. El commit usa la cuenta `nibaldox` identificada con `gh` y su correo noreply de GitHub; no se hizo push.

## Restricciones que debe conservar el siguiente agente

- `app.py` y `ui/` están protegidos. La excepción `ui/modulo_tronadura/` solo permite adaptadores/presentación; dominio en `core/`.
- Preservar la API legacy. Si un símbolo está en `core/__init__.py::__all__`, importarlo desde `core`; los demás desde su submódulo.
- Usar `build_reconciled_profile_v2` para código nuevo. El retorno legacy de tuplas continúa disponible con `DeprecationWarning`.
- Código y docstrings en inglés; UI en español y traducciones en `web/src/locales/es.json` **y** `en.json`. Sin comentarios nuevos de código salvo petición.
- Metros, grados y porcentaje; X Este, Y Norte, Z Elevación; azimut horario desde Norte.
- Mantener `value + unit + status + source + assumptions + warnings` en magnitudes sensibles. Datos no medidos permanecen nulos/con diagnóstico; no convertirlos en cumplimiento, cero o medición válida.
- No inferir altura de banco de 15 m ni explosivo ANFO. La altura es atributo del evento y las convenciones/unidades deben confirmarse.
- Mantener Cesium en `web/public/Cesium/`; no añadirlo como dependencia npm. Estilos con tokens del tema y Tailwind.
- No mezclar npm/pnpm sobre las dependencias instaladas. Una sesión anterior movió paquetes a `.ignored` antes de fallar; se restauraron. Comprobar el entorno antes de reinstalar.
- Confirmar propiedad y autorización antes de cerrar procesos. Los PID de la bitácora ya no acreditan propiedad. Usar datos y perfiles aislados para QA.
- Commits convencionales, sin `Co-Authored-By` ni atribución IA. No confirmar o publicar todos los cambios acumulados sin revisar su alcance.

## Qué está implementado y dónde continuar

| Área | Implementación y archivos relevantes | Regresiones/evidencia |
|---|---|---|
| DXF de superficies | `core/dxf_import.py`, `core/mesh_handler.py`, `api/dxf_uploads.py`, `api/routers/meshes.py`, `api/database.py`, `api/schemas.py`, `web/src/components/mesh/DxfImportDialog.tsx`, `MeshUpload.tsx` | `tests/test_dxf_import.py`, `tests/api/test_dxf_upload.py`, `test_dxf_pipeline.py`, `web/e2e/dxf-upload.spec.ts`; guía `docs/DXF_SUPERFICIES.md` |
| Corte y recuperación | `core/section_cutter.py`, `core/config.py`, `api/routers/process.py` | `tests/test_section_cutter.py`, `tests/test_api.py`; conservar el wrapper legacy y los avisos por superficie |
| Perfil conciliado | `core/profile_extract.py`, `core/profile_compliance.py`, serializers de `api/routers/process.py` | `tests/test_reconciled_profile_orientation.py`, `tests/test_reconciled_profile_serialization.py` |
| Matching e identidad | `core/profile_compliance.py`, `web/src/components/results/ProfileView/domain/` | `tests/test_comparison.py`, `tests/test_comparison_identity.py` y tests del dominio web |
| dH y mapa horizontal | `core/horizontal_deviation.py`, `api/routers/meshes.py`, `api/routers/process.py`, `web/src/utils/horizontalDeviation.ts`, `web/src/components/results/HorizontalDeviation*`, `Mesh3DViewer.tsx` | `tests/test_horizontal_deviation.py`, `tests/test_horizontal_heatmap.py`, `web/e2e/horizontal-deviation.spec.ts` |
| Puntajes y filtros | `core/reconciliation_summary.py`, `api/routers/export.py`, `Dashboard.tsx`, `BenchFilter.tsx`, `CompliancePlanView.tsx` | `tests/test_reconciliation_summary.py`, `tests/test_export_plan_view.py`, `web/e2e/compliance-plan.spec.ts` |
| Caché y estados de carga | `web/src/api/hooks.ts`, `ProfileView/presentation/ProfilesGrid.tsx`, `ProfileView.tsx` | `web/src/api/hooks.profiles.test.tsx`, `ProfilesGrid.test.tsx`, `ProfileView.selection.test.tsx` |
| Perfil, inspector y plano | `ProfileView/presentation/ProfileChart.tsx`, `BenchInspector.tsx`, `BenchTable.tsx`, `ProfilePlanThumbnail.tsx`, `planGeometry.ts` | Tests de presentación y `web/e2e/profile-scale.spec.ts` |
| Temas y controles | `web/src/stores/theme.ts`, `web/src/styles/globals.css`, `web/src/components/layout/`, `web/src/components/ui/ProjectControls.tsx` | Tests de layout/utils y `web/e2e/project-entry.spec.ts` |
| Tronadura | Dominio `core/calculo_tronadura.py`, `blast_*`, `explosive_properties.py`; adaptadores API y `BlastUploader.tsx` | Tests de procesamiento/procedencia; `web/e2e/dashboard-blast-upload.spec.ts` |
| Energía 3D | `core/blast_simulation/`, `api/routers/simulations.py` | Contratos científicos y auditorías Fase 2; `docs/BLAST_ENERGY_SIMULATION_PHASE_2.md` |
| Informes e IA | `core/report_generator.py`, `core/pdf_report.py`, `core/ai_v2/`, `web/src/components/export/` | `web/e2e/export-report-markdown.spec.ts`, `docs/MIGRATION_AI_V2.md` |
| Plotly bajo demanda | `web/src/components/charts/Plot.tsx`, `web/src/types/plotly-cartesian.d.ts`, `web/vite.config.ts` | `docs/MEJORAS_LOCAL.md`; ampliar el runtime si se añade un tipo de gráfico ajeno al bundle cartesiano |
| Portable | `entry_api.py`, `conciliacion-api.spec`, `electron/main.js`, `electron/builder.config.js`, workflows | Artefactos previos en `dist-portable/`; empaquetado nuevo pospuesto |

Las rutas de frontend abreviadas se resuelven bajo `web/src/components/results/`, salvo que se indique otro directorio. Para nombres completos usar `rg --files`.

## Contratos geométricos y de cumplimiento

- Altura/ángulo conservan tres estados: `CUMPLE`, `FUERA DE TOLERANCIA` hasta 1,5× el límite, `NO CUMPLE`. La berma cumple al alcanzar el mínimo configurado.
- Puntaje del banco `MATCH`: **berma 60 + altura 30 + ángulo 10**; puntaje del perfil = promedio de sus MATCH, aprobado desde **70**. Puntaje global = promedio de perfiles evaluables con igual peso. Sin datos evaluables: `SIN DATOS`.
- `MISSING`/`EXTRA` no entran al promedio. Filtrar bancos exige recalcular puntajes y colores del plano en UI/export; no reutilizar un puntaje global sin filtrar.
- El matching separa elegibilidad vertical del ranking horizontal; ventana de cota media estrictamente menor que `DETECTION.gap_match_threshold` (8 m por defecto). Conserva orden monotónico. No relajar ese contrato para ocultar bancos sin pareja.
- `bench_num` identifica diseño; `bench_num_topo` identifica topografía. No emparejar por número ni unir MISSING a un banco real ambiguo.
- Perfiles rich siguen recorrido físico de cresta a pata; arrays legacy conservan su contrato de orden. No usar el piso extendido como pata física al calcular dH.
- Corte: recortar primero al dominio de la sección, analizar conectividad después. La recuperación máxima es `min(resolution, DETECTION.max_profile_reversal_repair)`; el default del límite es 0,1 m. Preservar cotas y verticales; avisar `minor_profile_reversal_normalized`.
- Orígenes XY/XYZ finitos son válidos; usar XY para el plano vertical. Rechazar formas de 1 o 4 componentes y valores no finitos.
- dH = `(dTopo - dDiseño) * sign(dCresta - dPata)` a igual cota. Positivo sobreexcavación, negativo faltante; muestras 20/50/80% desde la pata de diseño. Medición independiente del matching; requiere cruce único.
- El heatmap conserva ausencia/ambigüedad con `deviation` nulo, sin patch medido. Los tramos entre cortes compatibles se interpolan; no extrapolar. Sector vacío `""` es seleccionable y se distingue de `null`.
- Query key de perfil incluye ambos IDs de malla; al completar reproceso, invalidar `['profile']`. No sustituir un error terminal por spinner indefinido.
- El motor de energía es un modelo comparativo no calibrado; no presentar su campo como daño/PPV/estabilidad. Preservar unidades, bloqueo del modo absoluto ante datos faltantes y aislamiento de sesión.

## Validación conocida y sus límites

Resultados provenientes de `docs/CONTINUAR_LOCAL.md`, **no ejecutados nuevamente el 7 de octubre**:

| Fecha | Resultado | Límite |
|---|---|---|
| 3 oct. | Backend: 2.307 recopiladas, 2.301 aprobadas, 5 omitidas y 1 fallo inicial de ambigüedad en heatmap | Arreglo posterior con focalizadas correctas; suite completa no repetida |
| 3 oct. | Frontend 466/466; dominio 100%; pipeline sintético aprobado | Anterior a cambios del 4 oct. |
| 4 oct. | Frontend 471/471 en 54 archivos; dominio 122/122 al 100%; TypeScript/ESLint correctos | Última suite web completa registrada, anterior a recuperación final |
| 4 oct. | Recorte: core 34; API 4 y heatmap 8; hooks/grilla 7 aprobadas | Etapa previa al parche final de retrocesos |
| 4 oct. | Mapa XY/XYZ: heatmap 10/10 y consulta real HTTP 200 | Inspección visual del overlay pendiente |
| 4 oct. | Recuperación final: cutter 36, API/recarga/heatmap 3, ProfileView 7 aprobadas | TypeScript y ESLint dirigido; sin build portable ni revisión visual final |

En la revisión documental del 7 de octubre se comprueban enlaces locales, coherencia con el código/configuración y whitespace del diff. No inferir que los recuentos históricos equivalen al total actual.

### Casos reales registrados para revisar

No reutilizar una sesión por UUID copiado de una entrada vieja: identificar primero la sesión actual y sus superficies/configuración.

- Caso de 28 secciones tras recorte: 110 comparaciones, diseño extraído en 28/28 y topo en 28/28; S03/S10/S12/S26 respondieron con 631–632 puntos topográficos y sin avisos. La inspección visual final de grilla quedó pendiente.
- Consulta de mapa con 70 orígenes XYZ: 2.930 celdas, 1.737 medidas y 1.193 no medidas; HTTP 200. No constituye verificación del overlay renderizado.
- Caso más reciente de 35 secciones: 103 filas después del reproceso. S26: 430 puntos raw/117 conciliados; S30: 426/111. Ambos: 2 bancos topográficos, 2 MATCH + 1 MISSING y aviso recuperable. Debe seguir visible el banco sin pareja.
- Configuración de ese caso de 35 secciones: resolución 0,1 m, umbral cara 28°, berma 5°, altura ±2 m, ángulo ±5°, berma mínima 7 m, inter-rampa/global ±5°. Son valores de esa sesión, **no nuevos defaults**.

## Pendientes, en orden sugerido para una futura tarea autorizada

1. **Revisión visual final web.** Recargar la página para descartar caché previa y verificar grilla/detalle de S03/S10/S12/S26 y, en el caso correspondiente, S30. Criterio: líneas diseño/topo presentes cuando el DTO tiene puntos, escala H=V, aviso recuperable legible, MISSING explícito y estados de error/reintento correctos.
2. **Overlay horizontal real.** Verificar render de sectores con nombre y sin sector, orígenes XY/XYZ, cambio de banco, leyenda y celdas no medidas. Criterio: selección e indicadores coherentes con payload, sin huecos coloreados como mediciones válidas y sin errores JavaScript.
3. **Validación integral del código final.** Repetir backend excluyendo OpenBlast, pipeline, frontend completo con cobertura, typecheck, lint, build web y E2E relevantes. Registrar fecha, comando, counts, skips/fallos y logs. No declarar todo verde con solo pruebas focalizadas.
4. **Archivos reales DXF/STL.** Validar capas/unidades y equivalencia del flujo concreto del usuario; las fixtures sintéticas no certifican todo exportador ni rendimiento de archivos reales grandes.
5. **Coherencia de despliegue antes de publicar.** Revisar los puntos detectados por lectura del código que se enumeran abajo. No se modificaron en esta tarea.
6. **Portable cuando el usuario lo retome.** Generar web sin PWA, sidecar y Electron con el código final; smoke completo aislado, archivos empaquetados/hash, persistencia y liberación del puerto. No presentar los outputs intermedios XYZ como release final.

### Inconsistencias de configuración para revisar

- `CONCILIACION_MAX_UPLOAD_MB` aparece en `render.yaml` y documentación histórica, pero no se encontró su lectura en `core/` o `api/`; el middleware HTTP y la inspección DXF usan `DEFAULTS.max_upload_mb` (500). No afirmar que cambiar esa variable modifica el límite actual.
- `render.yaml` declara `CONCILIATION_LOG_FORMAT` y `CONCILIATION_WORKERS`; `core/config.py` lee `CONCILIACION_LOG_FORMAT` y `CONCILIACION_WORKERS`. El prefijo no coincide. Revisar efecto antes de ajustar un despliegue.
- `deploy-frontend.yml` fija `VITE_API_URL` al host Render sin `/api/v1`; `resolveApiBaseUrl` conserva el valor y los hooks usan rutas como `/meshes`. Revisar si el host ofrece esas rutas antes de publicar; no se verificó el servicio remoto en esta tarea.
- `release.yml` busca AppImages en `electron/dist-portable/`, mientras `electron/builder.config.js` produce en `dist-portable/` de la raíz. Verificar captura del artefacto. El workflow manual `build-portable.yml` tiene un job que publica release; no usarlo como prueba inocua.
- `docs/BUILD.md`, `docs/PORTABLE.md` y algunos apartados de AGENTS conservan descripciones históricas de CI/Windows/recuentos. README describe los archivos de configuración actuales; al cambiar build, actualizar esas guías en el mismo trabajo.

Son hallazgos de documentación/inspección, no nuevas regresiones reproducidas ni autorización para desplegar.

## Comandos para retomar

Primero inspeccionar desde la raíz:

```powershell
git status --short
git diff --stat
Get-Command python,node,npm -ErrorAction SilentlyContinue
Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object LocalPort -in 8000,5173,5174,57890,57991
```

No cerrar listeners solo por aparecer en esta lista. El último estado observado el 4 de octubre era API 8000 con `CONCILIACION_DATA_DIR=data/web-dev`, Vite 5173 y una instancia portable en 57890; **no se consultó su estado actual**.

Si se requiere un entorno nuevo, activar `.venv`, usar un directorio de QA nuevo y un puerto libre. El arranque habitual de web/API está en README; para trabajar con una sesión real pedir o seguir la autorización específica y preservar sus ajustes.

Regresiones backend focalizadas, desde la raíz:

```powershell
.\.venv\Scripts\python.exe -m pytest tests/test_section_cutter.py tests/test_horizontal_deviation.py tests/test_horizontal_heatmap.py tests/test_comparison.py tests/test_comparison_identity.py tests/test_reconciled_profile_orientation.py tests/test_reconciled_profile_serialization.py tests/test_reconciliation_summary.py -v --tb=short
.\.venv\Scripts\python.exe -m pytest tests/test_api.py -k "profile_warnings or xyz_origin_profiles or profiles_success or profiles_out_of_range" -v --tb=short
```

Validación integral desde la raíz y luego `web/`:

```powershell
.\.venv\Scripts\python.exe -m pytest tests/ -v --tb=short --ignore=tests/test_openblast.py
.\.venv\Scripts\python.exe -X utf8 test_pipeline.py
Set-Location web
npm run test -- --coverage
npx tsc --noEmit
npm run lint
npm run build
npx playwright test
```

Playwright estándar puede iniciar o reutilizar API/Vite; aislar la base mediante `CONCILIACION_DATA_DIR` antes de ejecutarlo. La configuración Edge local `playwright.horizontal.config.ts` apunta a 5174 y requiere un servidor ya disponible. Algunas pruebas de integración web utilizan `uv`; comprobar sus prerrequisitos sin eliminar tests para conseguir un verde aparente.

Para la futura fase portable, las tres variables de build son `VITE_PWA=false`, `VITE_BASE=/`, `VITE_API_URL=/api/v1`; configurar todas antes de compilar. `entry_api.py` deriva y sobrescribe su directorio de datos desde APPDATA/XDG_DATA_HOME, por lo que un smoke del binario exige aislar ese perfil, no solo `CONCILIACION_DATA_DIR`.

## Cómo dejar el siguiente relevo

Actualizar este archivo con fecha/zona, resultado concreto, archivos editados, pruebas realmente ejecutadas y limitaciones pendientes. Conservar la evidencia histórica en `CONTINUAR_LOCAL.md`; no copiar PID o autorizaciones como permanentes. Vincular cualquier artefacto y comprobar que exista; indicar si queda ignorado por Git o si fue publicado. Diferenciar siempre implementación local, verificación por API, revisión visual y distribución final.

## Continuación local — 4 de noviembre de 2026, América/Santiago: filtros y colores 3D

Se trasladaron al visor 3D de pozos los filtros de Streamlit por malla, polígono, banco original, fase, longitud y carga, combinables con los filtros existentes. La API expone los atributos necesarios y conserva como ausentes los datos que faltan. Se incorporaron las 19 escalas continuas y la paleta categórica de Streamlit; carga y factor de potencia usan sus rangos fijos originales y la leyenda advierte la saturación. El panel permite ajustar ancho y alto mediante botones y adapta sus controles al espacio disponible. Los valores no disponibles se muestran en gris, sin convertirlos en cero.

Verificación: 33 pruebas focalizadas de API aprobadas; compilación web y ESLint de los componentes afectados aprobados. Se revisó visualmente el tamaño del panel con una sesión de demostración independiente; esa demostración no incluye pozos. Queda pendiente verificar visualmente los filtros y colores con los pozos reales y confirmar la interpretación espacial y las convenciones de coordenadas. No se modificaron los archivos del usuario ni Streamlit. La API y Vite se iniciaron localmente en 8000 y 5173; la API utiliza `data/web-prueba-20261102`. Los procesos y la disponibilidad deben comprobarse nuevamente en cualquier sesión futura.

La suite web completa pasó con 916 pruebas antes del último ajuste de limpieza de filtros; después de ese ajuste pasaron 66 pruebas focalizadas de filtros, paletas y visor. Las selecciones que dejan de existir al cambiar los datos se eliminan con aviso, y las categorías vacías se consideran «Sin dato».

## Continuación local — 4 de noviembre de 2026: ajuste del panel 3D

A solicitud del usuario se reemplazaron los cuatro botones de tamaño por un tirador discreto en la esquina inferior izquierda del panel. El arrastre ajusta ancho y alto dentro del visor; también admite flechas con el control enfocado y Shift para pasos mayores. Textos disponibles en español e inglés. Se verificó visualmente el arrastre en una pestaña de demostración independiente, sin tocar la sesión de trabajo. Pasaron 111 pruebas focalizadas del visor y traducciones, además de ESLint dirigido y compilación de tipos TypeScript. La validación con pozos reales indicada arriba sigue pendiente.

## Continuación local — 4 de noviembre de 2026: rendimiento al importar tronadura

Se perfilaron las 20.939 filas del CSV aportado y el diseño f12b_v2.2.stl sin alterar datos ni sesión del usuario. La lectura CSV ronda 0,38 s; los costes principales eran el muestreo geométrico, el reporte de áreas de influencia y la conversión de registros. Se optimizaron `core/design_surface_sampling.py` (caché dispersa de métricas de triángulos), `core/blast_metrics.py` (asignaciones agrupadas y agrupación de sitios, con compatibilidad de índices no únicos) y `_df_to_accepted_records` en `core/calculo_tronadura.py`. No se cambiaron fórmulas ni tolerancias. Las 20.939 muestras coincidieron con la referencia previa en estado, cota, método y razón; también se comparó el payload completo y casos de duplicados, fuera de dominio e índices no únicos. Las hipótesis espaciales de la medición no validan CRS ni significado de las inclinaciones.

La preparación de resultados se midió antes/después en 27,37/8,11 s y el muestreo en 14,71/2,34 s en mediciones separadas; cambió la carga del equipo entre pruebas. En una última medición integrada offline, con el equipo bajo carga, muestreo más preparación tardaron 28,29 s (18.470 aceptados y 2.469 fuera). No incluyen transmisión, escritura en base ni respuesta HTTP, y no son una garantía de tiempo final. En web se añadió porcentaje únicamente para transferencia y después un mensaje de análisis sin porcentaje inventado.

Pruebas: 73 de Voronoi/conservación, 92 de cálculo y API, 29 de superficie/importación y 32 de interfaz, más compilación TypeScript y ESLint dirigido, aprobadas. Se reinició la API local con `data/web-prueba-20261102` y salud OK; Vite respondió en 5173. Una operación en curso durante el reinicio pudo interrumpirse. Aún falta medir la importación completa desde la interfaz con la API optimizada y datos reales en una sesión de prueba aislada.

## Continuación local — 4 de noviembre de 2026: bloqueo tras importar pozos

Tras una carga real, la API registró POST exitoso y 20.939 pozos persistidos; la pantalla se bloqueó al montar automáticamente un visor que creaba una esfera y una etiqueta HTML por pozo. Se modificó `BlastHoles3DViewer` para cargar el visor solo a solicitud y usar instancias compartidas, con exclusión explícita de cotas inválidas. `BlastUploader` usa resumen de conteo y pide una respuesta de importación compacta, manteniendo diagnósticos; el contrato previo completo sigue siendo el predeterminado para otros clientes. Se añadió recuperación explícita de sesión mediante fragmento temporal, eliminado antes de peticiones; `GET /session/recovery` verifica existencia de sesión y devuelve sus mallas, sin crear datos.

Se reinició la API de la base `data/web-prueba-20261102`. En una nueva pestaña se recuperó la sesión existente del usuario y se verificó visualmente que Tronadura muestra 20.939 pozos persistidos y 48 secciones, con visor cerrado y pantalla respondiendo. No se modificaron los datos de esa sesión. La consulta de correlación tardó en abrir antes de mostrar la tabla; no se midió formalmente. Se aprobaron 52 pruebas focales web de recuperación, visor y carga; 25 pruebas API de recuperación y carga; y compilación TypeScript. El visor instanciado se probó con datos sintéticos; queda pendiente revisar su apertura con todos los pozos reales.

## Continuación local — 4 de noviembre de 2026: revisión de tronadura Streamlit/web

Revisión estática de funciones del módulo de tronadura, correlación y simulación, sin cambios a la sesión del usuario ni ejecución comparativa de ambos flujos. Se preparó `docs/REVISION_TRONADURA_STREAMLIT_WEB.md` con matriz y referencias. Prioridades: falta filtro temporal de fecha de levantamiento en la correlación web revisada; mapeador general de columnas incompleto; faltan flujos visibles de archivos de diseño/rig y cumplimiento. La web ya incluye correlación por sección, OLS, filtros y colores en visor principal, proyecciones y simulador; no se debe asumir que la disponibilidad de un cálculo en core equivale a una función expuesta. Resultados y paridad completos con datos reales quedan pendientes de prueba.

## Pausa solicitada — 4 de noviembre de 2026: plan e implementación inicial de tronadura

El usuario indicó «dejaremos el trabajo hasta acá por hoy». Se detuvo el desarrollo y a los subagentes. El plan completo está en `docs/PLAN_MEJORA_TRONADURA_WEB.md`, organizado en seis entregas. Solo la primera entrega está parcialmente implementada; no tratar la hoja de ruta como terminada.

Cambios de esta continuación: API con `survey_date` en correlación y modelo de daño, corte efectivo de 7 días según el motor y conteos de fechas ausentes/excluidas; controles temporales web y barras separadas para densidad lineal (kg/m) y longitud cargada (m). Importación con preview CSV/XLSX de 20 filas, hojas y mapeo optativo de 20 campos, conservando rechazos y la selección explícita sobre alias. `apply_mapping` y `procesar_pozos` tienen opciones aditivas para preservar filas inválidas en API, con compatibilidad de defaults legacy. Se comprobó preview en CSV/XLSX reales (~0,08/1,04 s, 20 filas cada uno), solo lectura. No se modificó la sesión del usuario ni se activó una nueva versión de los servidores locales durante esta continuación.

Verificación parcial: API temporal 19 pruebas, importación 24 pruebas y frontend temporal/hooks 26 pruebas aprobaron; el subagente separó histogramas y sus 4 pruebas pasaron. La interfaz del mapeador sigue pendiente de cierre: sus pruebas anteriores requerían adaptación al nuevo preview y confirmación y no se confirmó aún un resultado verde completo. Verificar también confidence legible/traducida, cambios de hoja en carrera y validación de campos opcionales. La revisión independiente de implementación quedó interrumpida por la pausa. Antigravity revisó el plan en modo lectura y sus observaciones quedaron incorporadas. Falta terminar pruebas de integración/frontend, revisar traducciones, compilar/build/lint final, verificar visualmente y actualizar el estado de la entrega 1 antes de continuar con las siguientes.

Al recoger las verificaciones que ya estaban en ejecución al solicitar la pausa: 147 pruebas backend focalizadas aprobaron (importación, mapeo, cálculo, superficie, correlación y daño); `npx tsc -b` terminó correctamente. Esto no cierra las pruebas de interacción del mapeador ni la revisión visual pendientes.

## Traslado a otro equipo — 4 de noviembre de 2026

El usuario solicitó subir todo el trabajo a GitHub para continuar en otro PC. Se prepara la rama de continuidad `codex/continuidad-tronadura-20261104`, incluyendo los cambios de código, pruebas, planes y documentación de las sesiones previas. Consultar `docs/RETOMAR_OTRO_PC.md` para obtener la rama, instalar dependencias y retomar. Se conserva el estado parcial y sus verificaciones pendientes; esta copia no acredita cierre de la entrega ni publicación de la aplicación. Los archivos de entrada y la base de datos locales permanecen fuera de Git por sus reglas de exclusión y requieren copia separada.
