# Inestabilidades DXF — Fase B API y webapp

> **Para Hermes:** ejecutar tarea a tarea con `codebase-coordination`; escritores delegados, coordinador verifica y commitea. Usuario autorizó comenzar Fase B; no pedir aprobación repetida.

**Objetivo:** trasladar a API/SQLite/React el flujo validado en Streamlit: múltiples DXF por banco, capas 3D/planta/perfil, marcas y filtro en tabla y resumen inicial del dashboard.

**Arquitectura:** reutilizar `core/instability_import.py` y `core/instability_crossing.py`; persistir fuentes y un snapshot derivado por sesión fuera de settings/results. POST explícito calcula; GET solo lee y clasifica vigencia. React consume DTOs estables, sin reproducir geometría analítica.

**Stack:** Python/SQLite/FastAPI/Pydantic/ezdxf/shapely; React/TypeScript/TanStack Query/Three/Plotly/i18next existentes. No dependencias nuevas salvo necesidad demostrada.

## Estado y límites

- Worktree `/home/xodla/archivos/12_WindSurf/46-conciliacion-geo-v02-inestabilidades`, rama `feat/instabilities-dxf`, base Fase A `95d78bc` limpia. La preview Streamlit :8503 queda intacta.
- Intérprete: `PYTHONPATH=. /home/xodla/archivos/12_WindSurf/46-conciliacion-geo-v02/.venv/bin/python` desde worktree. Venv local ausente.
- `web/node_modules` ausente; existe el del checkout principal. Crear enlace al comenzar gates web, no reinstalar por defecto.
- Suite previa: 4809 passed / 9 skipped. Subida/corte/figuras F12 y F9 probadas en navegador, no certificación operacional.
- Fuera de alcance: IA, reportes con inestabilidades, cambiar cumplimiento, fusionar main, push/despliegue. Streamlit sin nuevos cambios salvo un core con paridad estricta.
- Modelos: conservar configuración de delegación que el usuario tenga al despachar; no fijar modelo desde notas históricas.

## Mapa verificado antes del plan

1. `api/routers/process.py:509–531` guarda extracciones completas y elimina `bench_design`/`bench_real` de resultados. El adaptador debe reconstruir por `bench_num`/`bench_num_topo` a partir de `extraction_cache`, NO por cota ni banco999.
2. `api/database.py:899–912` carece ORDER BY; la edición reconciliada reinserta la sección al final. No usar índices filtrados del navegador para unir flags.
3. `core/instability_crossing.py` contiene el contrato canónico. Semántica aprobada: solo cara; traslape vertical >0,5m; longitud de unión; no evaluable distinto de No; MISSING usa diseño; medias soloMATCH.
4. `ui/` contiene validación de lote y triangulación de presentación, no importarlo desde API. La API valida el lote por sí misma; centralizar reglas puras solo si evita duplicación real sin tocar UI aprobada.
5. Los renderers web usan centros locales. Three recibe `(x-cx,z-cz,-(y-cy))`: restar centro EN DOUBLE antes de convertir a Float32.
6. `make_valid` patológico medido por mapa:100 vértices0,27s,300 vértices9,6s,600>60s; reales~9ms. No exponer hilo ilimitado ni repetir reparación por sección.
7. La configuración de entorno de upload sí se lee; no copiar el texto histórico obsoleto del HANDOFF.

## Decisiones de coordinación (no requieren nuevas preguntas)

- Preview sin persistencia y apply de un paso con archivos reenviados, sin almacén pending por proceso. Así no depende de enrutar inspect y confirm al mismo worker.
- Limitar lote a16archivos,25MiB por archivo,100MiB agregados, respetando además `CONCILIACION_MAX_UPLOAD_MB` HTTP existente. Límites de servicio documentados, no parámetros geotécnicos. Rechazo explícito, sin truncar/reparar aproximaciones.
- Cómputo pesado en subproceso con límite temporal30s y máx2jobs concurrentes por proceso API; terminar hijo al vencer. Experimento de memoria/cancelación obligatorio antes de conectar router. No iniciar procesos multiproceso persistentes que multipliquen mallas/cachés.
- Guardas de snapshot incluyen archivos/opciones/versiones, secciones, resultados ORDENADOS con contenido, extracción, estado del proceso y metadata de mallas/settings_version. No usar solo updated_at ni solo COUNT/MAX. Cambiar mallas/settings vuelve obsoleto el advisory sin modificar resultados oficiales.
- GET no crea sesiones ni recalcula geometría. `CURRENT/STALE/NOT_AVAILABLE` son estados servidor; STALE nunca envía flags/summary viejos como vigentes.
- Preservar IDs locales visibles `stem#index`; añadir `file_id` UUID de almacenamiento para operaciones. Nombresbase/sha duplicados dentro de una sesión se rechazan atómicamente.

## Contratos congelados de primera ola

### Persistencia B1

Crear `api/instability_db.py`; `ensure_instability_schema(conn)` llamado por import local desde `api.database.init_db` antes commit.

Tablas aditivas:
- `instability_files`: `id TEXT PK`, `session_id FK sessions ON DELETE CASCADE`, `source_file`, `stem_key`, `sha256`, `size_bytes`, `raw_data BLOB`, `importer_version`, `import_options TEXT`, `result_json TEXT`, `overlay_json TEXT`, `uploaded_at`; UNIQUE(session_id,stem_key), UNIQUE(session_id,sha256).
- `instability_snapshots`: `session_id TEXT PK FK sessions ON DELETE CASCADE`, `guard_fingerprint TEXT`, `crossing_fingerprint TEXT`, `payload_json TEXT`, `created_at`. Una fila por sesión, no historial ilimitado.

Firmas literales B1:
```python
class InstabilityRevisionConflict(ValueError): ...
class InstabilityDuplicateFile(ValueError): ...
def ensure_instability_schema(conn) -> None: ...
def replace_files(session_id: str, items: list[dict], *, expected_revision: str | None = None) -> dict: ...
def list_files(session_id: str) -> list[dict]: ...
def get_file(session_id: str, file_id: str) -> dict | None: ...
def delete_file(session_id: str, file_id: str, *, expected_revision: str | None = None) -> bool: ...
def clear_files(session_id: str, *, expected_revision: str | None = None) -> int: ...
def files_revision(session_id: str) -> str: ...
def load_snapshot(session_id: str) -> dict | None: ...
```

`items` contienen exactamente fuente importada por backend: `id` UUID generado por llamadorservidor, `source_file` basename, `stem_key` casefoldstem, `sha256` hexbytes, `size_bytes`, `raw_data` bytes, `importer_version`, `import_options` dict, `result` dict desde serializer real, `overlay` dict. JSON se serializa con allow_nan=False antes transacción. B1 no importa Streamlit, routers ni dataclasses core. `list_files` no devuelve raw_data/result/overlay; `get_file` sí devuelve originales y dicts decodificados. Revisión SHA256 canónico sobre id/nombre/sha/version/opciones/resultado/overlay, ordenando por id; vacío estable. Operaciones no crean sesiones; escritura a sesión inexistente falla por FK. `expected_revision` si se entrega se compara dentro BEGIN IMMEDIATE antes mutar, mismatch rollback/excepción. Fallo validación/duplicado conserva banco anterior. Lecturas son read-only (sin INSERT ni init implícito). Nunca modificar settings ni results. B1 snapshots solo crea esquema/load; guardar CAS se agrega en B5 cuando guard completo cierre.

### Adaptador B2

`api/instability_adapter.py`:
```python
def attach_bench_geometry(rows: list[dict], design_extractions: dict, topo_extractions: dict) -> list[dict]: ...
def comparison_row_key(row: dict) -> str: ...
```
Extracciones dict por nombresección; cada valor payload de `_extraction_to_dict` real. Usar campos literales BenchParams necesarios con precisión original, constructor desde datos completos, sin defaults que fabriquen geometría. MATCH diseño[bench_num]/topo[bench_num_topo]; MISSING solo diseño; EXTRA solo topo. Lookup ambiguo o faltante =>objetoNone, warning/noevaluación del core. NO recrear mallas. Copias nuevas preservan filas originales.

`comparison_row_key`: JSON canónico COMPACTO de `[section,type,bench_num,bench_num_topo,level]` (con nulls), no concatenación `|` ambigua. Frontend misma firma basada en esos cinco campos; no depende de orden en UI. Duplicados exactos de esa llave se declaran ambiguos: no aplicar flags arbitrariamente. `row_index` conserva índice canónico completo del servidor solo como diagnóstico. Orden de lectura SQL se vuelve explícito `ORDER BY id` manteniendo API existente sin campos nuevos.

## Contrato HTTP para congelar en B3 (propuesta hasta revisión)

Router `/api/v1/instabilities`:
- `POST /preview`: multipart `files` repetido y `manifest` JSON lista `[{'units':int|null,'bench_level':float|null}]`; inspecciona, valida, responde previews/diagnósticos sin persistir. Si unidades desconocidas devuelve preview bloqueado, no asumir metros. Sin estado pending.
- `PUT /files`: mismo multipart, más `expected_revision` opcional; valida/reimporta todo, replace atómico. Acepta solo unidades confirmadas y almenos1polígono por archivo; nulos de banco explícitos permitidos con advertencia. `DELETE /files` vacía, `DELETE /files/{file_id}` elimina uno. Reemplazar lote también permite editar banco/unidades sin nuevo PATCH.
- `GET /files`: `{revision,files:[FileSummary]}`.
- `GET /overlay`: `{revision,polygons:[PolygonOverlay]}`, geometría ya serializada (sin shapely GET).
- `POST /recompute`: snapshot de estado consistente -> dominio -> CAS; retorna StorageResponse.
- `GET /crossing`: StorageResponse, nunca compute. Vacío sin snapshot =>NOT_AVAILABLE, drift=>STALE.

`StorageResponse`: `storage_state:CURRENT|STALE|NOT_AVAILABLE`, `reasons:string[]`, `files_revision:string`, `analysis_revision:string|null`, `fingerprint:string|null`, `summary:Summary|null`, `bench_flags:BenchFlag[]|null`, `crossings:Crossing[]|null`, `unsampled_instability_ids:string[]`, `warnings:string[]`, `versions:{importer,crossing,storage}`. NoFalse en un payload stale. Cada flag incluye `row_key` además del contrato core.

`PolygonOverlay`: `file_id`, `instability_id`, `source_file`, `layer`, `index`, `phase`, `pattern_ids`, `declared_bench_level`, `z_min/z_max/plan_area_m2`, `vertices` originales WCSdouble, `plan_parts` lista de `{exterior:XY[],holes:XY[][]}`, `mesh:{vertices:XYZ[],faces:int[][]}|null`. Triangulación equivalente a Streamlit; visual solo, no volumen. Schema estricto prohíbe NaN/Inf.

UUID/session auth según middleware existente; todas las operaciones aíslan sesión y file ownership; identificadores ajenos no revelan información. Guardar solo sid del servidor, no body. Cómputo ocupado/cambioCAS=>409, formatos422, límite413, timeout408/422 tipado uniforme decididoB3, no500crudo.

## Microtareas y aceptación

Cada tarea de código: RED pruebas focales ->implementación mínima->GREEN. Coordinador inspecciona diff/gates y commitallowlist, escritores nunca git mutante.

| ID | Un entregable | Archivos propios | Prerequisitos / gate |
|---|---|---|---|
| R0 | Revisión read-only del plan | ninguno | Antes primer writer; arbitrar abajo |
| B1 | CRUD fuente SQLite atómico | `api/instability_db.py`, hook `api/database.py`, `tests/test_instability_db.py` | R0; tests FK/aislamiento/dedup/CAS/rollback/json/restart |
| B2 | Reconstrucción filas y claves | `api/instability_adapter.py`, `tests/test_instability_adapter.py` | R0; paridad productorreal y múltiplesEXTRA999 |
| B3a | Codec dataclasses y overlayDTO | `api/instability_codec.py`, `tests/test_instability_codec.py` | B2; JSONroundtrip/cruceparidad/triangulaciónrepair |
| B3b | Schemas HTTP estrictos | `api/instability_schemas.py`, `tests/api/test_instability_schemas.py` | B3a, contrato revisado; null/false/0/version |
| B4a | Reparación por polígono una vez | `core/instability_crossing.py`, `tests/test_instability_crossing_sections.py` | Sin cambiar resultados públicos; spy callcount y reales |
| B4b | Worker cancelable acotado | `api/instability_worker.py`, `tests/api/test_instability_worker.py` | B3a,B4a; timeoutmatahijo/cleanup/concurrencia/eventloop |
| B5a | Snapshot consistente y guardsCAS | `api/instability_db.py`, `tests/test_instability_snapshot.py` | B1,B2; cambianinputs durante cálculo rechaza |
| B5b | Servicio dominiosnapshot | `api/instability_service.py`, `tests/api/test_instability_service.py` | B2,B3a,B4b,B5a |
| B6a | Router files/preview/overlay | `api/routers/instabilities.py`, `api/main.py`, `tests/api/test_instabilities_files.py` | B1,B3b,B4b; readback exacto y atomicidad |
| B6b | Router recompute/cruce | mismo router, `tests/api/test_instabilities_crossing.py` | B5b,B6a; cold/current/stale/invalidation/concurrent |
| B7a | TS DTO y hooks | `web/src/api/instabilities.ts`, `web/src/api/instabilities.test.tsx`, `web/src/api/types.ts` | API verificada, sin inventar wire |
| B7b | Invalidación consultas | `web/src/api/hooks.ts`, `web/src/stores/aiChat.ts`, tests existentes deinvalidación | B7a; sección/proceso/reconciliado/mallas/reset |
| B8 | Traducciones ES/EN | `web/src/locales/es.json`, `en.json`, `__tests__/locales.test.ts` | DTOcerrado y clavescoordinadas |
| B9 | Cargador web | `web/src/components/instability/InstabilityUploader.tsx`, test, `web/src/components/layout/LeftSidebar.tsx` | B7a,B8 |
| B10 | Capa3D | `web/src/components/mesh/InstabilityLayer.tsx`, test, `Mesh3DViewer.tsx` | B7a; centerrestadoubleantesfloat32 |
| B11 | Capa planoSVG | `web/src/components/results/InstabilityPlanOverlay.tsx`, test, `CompliancePlanView.tsx` | B7a; anillos/holes/revisión |
| B12 | Banda perfil | `ProfileView/presentation/ProfileChart.tsx`, `FilterBar.tsx`, dominiofilters/persistencia/tests | B7a,B8; 100%dominio y aviso rangoZglobal |
| B13 | Tablaadvisory | `web/src/components/results/instabilityRows.ts`, test, `ResultsTable.tsx` | B7a,B8; rowkeynoíndicefiltrado, ambigüedad— |
| B14 | Dashboardresumen | `web/src/components/results/InstabilitySummaryPanel.tsx`, test, `Dashboard.tsx` | B7a,B8; inicial y mediasdelservidor |
| B15 | QA integrado y evidencia | coordinador, correctivosdelegados | fullsuites/build/lint/browserreales y aislamiento |

No despachar B3b hasta validar interfaz realB3a. B1 yB2 en paralelo con ownershipdisjunto. B4a puede correr trasB2 pero no en mismo archivo que nadie. B5a yB1 serializados por DBmódulo. B6a/B6b serializados porrouter. Web trasB6, luegoB9–B14 en paralelo hasta4agentes con ownershipporarchivo, reservando locales a B8.

### Gates reproducibles

- Python focal: `PYTHONPATH=. /home/xodla/archivos/12_WindSurf/46-conciliacion-geo-v02/.venv/bin/python -m pytest tests/test_instability_db.py tests/test_instability_adapter.py -q -p no:cacheprovider` (cada archivo solo cuando exista).
- Backend completo: `systemd-run --user --scope -q -p MemoryMax=6G -p MemorySwapMax=0 env PYTHONPATH=. .../.venv/bin/python -m pytest tests/ -q -rs --ignore=tests/test_openblast.py -p no:cacheprovider`.
- Web desde `web/`: `npx tsc -b`, `npm run test:domain`, `npm run test`, `npm run lint`, `npm run build` (obligatorio; no basta tsc raíz).
- Preview API propia con `CONCILIACION_DATA_DIR` scratch, puerto libre; web puerto propio con proxyAPIexplícito. No DB del usuario.
- Browser DXFreales F12/F9 y STL locales noviembre; verificar cargar/releer/raw persistidos, reinicioAPI, recalcular/stale, capas, tabla filtrada, dashboardinicial, recargas no convierten ausente en No. Demo pública hooks vacíos sin requerirAPI.
- Exportes oficiales y Streamlit siguen iguales; no filasauxiliares en results/settings.

## Arbitraje de R0

R0 `deleg_3abb1510` recibido y arbitrado. Estas correcciones prevalecen sobre el texto anterior:

1. B1 posee también el `ORDER BY id` de `database.get_results` para ambas variantes (global y sección); B2 nunca escribe database.py.
2. Adaptador estricto propio, sin importar `_dict_to_bench` ni routers. Objeto ligero de solo geometría (cuatro campos float) válido para el core; no defaults inventados ni float(None). MATCH requiere ambos bancos identificados sin ambigüedad; si uno falta, poner AMBOS a None para impedir fallback silencioso a diseño. MISSING solo diseño y EXTRA solo topo. Duplicados de número de banco, sección extraída o identidad de fila => no evaluable, no escoger el primero.
3. El DTO B3 añade `row_bindings` con `{row_index,row_key,identity:{section,type,bench_num,bench_num_topo,level},evaluation_state:EVALUATED|UNEVALUABLE|AMBIGUOUS}`. El frontend usa el `row_key` emitido por servidor y une contra `identity` de resultados usando comparación JS de los mismos cinco campos; no reconstruye hashes ni confía en el índice filtrado. Ausencia de flag siempre no evaluable (—), nunca No. No normalizar sentinela999 a null: conservar los datos fuente. La clave B2 conserva JSONcompacto con ensure_ascii=False, y publica vectores de prueba; es interna al servidor.
4. B1 recalcula sha256 y size_bytes de raw_data y stem_key de basename servidor. Si metadatos aportados contradicen los bytes, rechazar, no corregir silenciosamente. Acepta `result`/`overlay` como JSON opaco hasta codecB3, sin fingir serializer aún inexistente. JSONestricto antes BEGIN.
5. list_files ordena `stem_key,id` explícitamente. get_file/list/load no crean sesiones. Writes requieren sesión existente en DB; router futuro garantiza bootstrap/validaciónUUID en escrituras y nunca en GET. Foreign file_id indistinguible de desconocido.
6. B4b queda gated por experimento de spawn en PyInstaller; no afirmar compatibilidad portable sin prueba. Usar semáforo DXF existente o justificar budget global; añadir ownership `entry_api.py`/spec solo en tarea de packaging específica si necesaria. Los límites se comprueban streaming además de Content-Length.
7. B6a incluye `conciliacion-api.spec` hiddenimports. B7b puede añadir únicamente invalidación de nuevas consultas a las constantes compartidas aiChat, sin herramientas nuevas ni cambios funcionales de IA.
8. Esquema y guardas sanitizan estrictamente NaN/Inf; no publicar resultados obsoletos. Las decisiones de protecciónCPU y límites son internas a coordinación, no preguntas bloqueantes al usuario.

F1–F6 quedan cerrados como contrato para B1/B2. F7–F10 se incorporan en sus tareas dependientes y se verificarán antes de exponer router.

## Seguimiento

| Tarea | Estado | Evidencia |
|---|---|---|
| Mapa API/React | Recibido, revisado parcialmente por coordinador | `deleg_6f740b3d`; stripping, SQLsinorden y fuentesextracción comprobados por lectura propia |
| R0 | Revisado y arbitrado por coordinador | deleg_3abb1510; condiciones F1–F6 cerradas en sección Arbitraje, incorporadas literalmente a briefs |
| B1 | Verificado por coordinador | Commit d3862dc; gate integrado230passed, diff leído. Probe propio DXF F9 exact rawbytes+5polys y dos threads mismo expected_revision:1commit/1conflict (CASreal). |
| B2 | Verificado por coordinador | Commit690ca0b; adaptador leído, gate integrado230passed y pruebasparidad productorserializerreal +DXFF12/F9 sin skips. |
| B3a | Verificado por coordinador | Commit010f0d2; gateconjunto295passed. Probe propio DXF2:roundtripJSONexacto, overlays4+5polys con36+79caras, JSONestricto. |
| B4a | Verificado por coordinador | Commit6889462; diff5líneas leído, gate295passed. Probe propio27secciones9polys:9plan_geometry y35cruces, sin globalcache. |
| B4b experimento | Recibido; Python verificado por subagente | Spawn Linuxcancelación/watchdog/eventloop probado, PyInstaller ausente y Windows NO probados. Implementación no se presenta como portable verificada. |
| B3b | Verificado y commit94a5adc | Gateconjunto599passed, realDXF2+schemas estricto; sinpush. |
| B4b | Verificado Linux, commit2eecd28 | Gateconjunto599passed; subagenteprobócancelación CPU/GEOS/watchdog/budget/eventloop. No PyInstaller/Windows, frozen sigue gatependiente. |
| B5a | Verificado y commit430c767 | Guardas CAS ylectura consistente; gateconjunto599passed, sinpush. |
| B5b | Verificado commit77285f2 | Gatepropio897passed, último413 cerrado; E2ErealHTTPreadback, CAS/SQLiteBUSY/ambiguousflag verificados. |
| B6a | Verificado commit7028c14 | Gatepropio896passed inclE2ErealF12F9. Lecturaslean sinparseoverlayenfiles/cruce, CASmantienerevisióncubriendotextooverlay, SQLiteBUSY503 sinmascarotrosSQLerrors. |
| B6b | Verificado commit8d86405 | Gatepropio896passed inclE2Ereal yCORS. HeaderUUIDtambiénpreview sinDBwrites,Busy503RetryAfter5, límites413,CORSIfMatch/RetryAfter. |
| B7a | Verificado commitde94b8a | Gatepropio328webtests (12hooks+316locales), tscapp ybuild producción reales. Sesiónreactiva/invalidaciones secierranB7b. |
| B8 | Verificado commit897c0b5 | Namespace64clavesES/EN, gatepropio328passed ybuildreal. |
| B7b | Verificado commit8aabd65 | Gatepropiofullweb1891passed ybuildprod; sesiónreactiva/requestsligados/invalidationstale. PWAapi-cachepreexistente encontradoQA, correctivopendiente. |
| B9 | Verificado commitf621969 | Gatepropio1891webpassed/build, preview/aplicaciónconfirmada enUIcomponent; browserrealpendiente. |
| B10 | Verificado commitfed9542 | Gatepropio1891webpassed/build, precisiondouble→Float32 yrevisiongating. WebGLrealpendiente. |
| B13 | Verificado commit29cb641 | Gatepropio1891webpassed/build; nullable/dups/bindingstests. Labeltraslapeverticalincorrecto corregiráB14 segúncore191longitudproyectadaejeperfil. |
| B11/B12/B14 | Verificados y commitsf3abaf1/c323631/1cf2075 | Gatepropiofullweb1977passed/build. AuditorHIGH PWA confirmado, correctivo deleg_aa13d061; nohandoffprodantescierre. |
| QA correctivos | Verificado commits25da928/edef8ee | Gatepropiofullweb1999passed+build+lint0errores; compiledSW sin APIcache ycleanupscript presente. Backendfull5793passed7skipped logleído porcoordinador(cgroup6GiB). |
| B15 | QA web cerrado; portable no verificado | Backend5793passed7skipped (2legacy+5sidecar), webfinal2000passed/build. BrowserNov:9polys108rows4crossings0afectadaslegítimo; perfilPlotly/WebGL115faces/toggle/STALE→CURRENT. F9real97rows5afectadas, filtroUI5exactas, mediasMATCHcorrectas. Excel4103celdasiguales(soloFechaGeneracióndifiere); rawDXFexactos yresultsSHAigual. Responsivecommitb66b308 verificado enappreal. Sinpush/merge/despliegue. |
