<p align="center">
  <img src="./assets/readme/hero.svg" width="100%"
       alt="Conciliación Geotécnica: comparación de superficies de diseño y topografía real para taludes de minería a cielo abierto">
</p>

<p align="center">
  <a href="https://github.com/nibaldox/conciliacion-geo-v02/actions/workflows/ci.yml"><img src="https://github.com/nibaldox/conciliacion-geo-v02/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/nibaldox/conciliacion-geo-v02/actions/workflows/deploy-frontend.yml"><img src="https://github.com/nibaldox/conciliacion-geo-v02/actions/workflows/deploy-frontend.yml/badge.svg" alt="Despliegue web"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green" alt="Licencia MIT"></a>
  <a href="https://nibaldox.github.io/conciliacion-geo-v02/"><img src="https://img.shields.io/badge/Demo-GitHub%20Pages-blue" alt="Demo web"></a>
</p>

<p align="center">
  <a href="https://nibaldox.github.io/conciliacion-geo-v02/">Demo web</a> ·
  <a href="ARCHITECTURE.md">Arquitectura</a> ·
  <a href="CONTRIBUTING.md">Contribuir</a> ·
  <a href="docs/HANDOFF.md">Continuidad para agentes</a>
</p>

# Conciliación Geotécnica v02

Herramienta de código abierto para comparar el diseño de taludes con su construcción real en minería a cielo abierto. Importa superficies 3D, genera secciones, extrae parámetros de bancos, evalúa tolerancias e integra datos de perforación y tronadura. Permite revisar los resultados en planta, perfiles y vista 3D, y exportar informes.

**Documentación revisada el 7 de octubre de 2026** (America/Santiago). Incluye los cambios locales registrados hasta el 4 de octubre, consolidados en Git local por solicitud del mantenedor el 7 de octubre. Consultar `git log -1` para identificar el commit: su presencia local no demuestra que esté publicado en la demo o incluido en una versión portable. El foco actual es finalizar la versión web; el siguiente empaquetado portable está pospuesto.

## Contenido

- [Funciones y actualizaciones](#funciones-y-actualizaciones)
- [Cómo se calcula el cumplimiento](#cómo-se-calcula-el-cumplimiento)
- [Propuesta de cumplimiento guiada](#propuesta-de-cumplimiento-guiada)
- [Flujo de trabajo](#flujo-de-trabajo)
- [Instalación y ejecución local](#instalación-y-ejecución-local)
- [Arquitectura y API](#arquitectura-y-api)
- [Configuración](#configuración)
- [Pruebas y estado de validación](#pruebas-y-estado-de-validación)
- [Despliegue y portable](#despliegue-y-portable)
- [Limitaciones y solución de problemas](#limitaciones-y-solución-de-problemas)
- [Documentación y continuidad](#documentación-y-continuidad)

## Funciones y actualizaciones

### Superficies y secciones

- Carga de STL, OBJ, PLY y DXF para diseño y topografía; se admiten superficies abiertas.
- Importación DXF con inspección de capas, unidades, extensión XYZ y advertencias antes de confirmar. Admite `3DFACE`, POLYFACE, `MESH` plano, bloques transformados/anidados y `MINSERT`. Las opciones se conservan al reconstruir la malla desde SQLite. [Guía DXF](docs/DXF_SUPERFICIES.md).
- Límite del cargador STL ampliado a **250 MiB** (262.144.000 bytes). El límite HTTP de la API es independiente y, por defecto, **500 MiB** por petición.
- Definición de secciones desde archivos CSV/TXT/DXF, líneas y polilíneas, o selección en la vista 3D; edición de coordenadas, azimut, longitudes y sector.
- Extracción de caras, alturas, bermas, rampas y puntos de cresta/pata; comparación de bancos con asignación global y restricciones geométricas.

### Perfiles y resumen

- Temas claro/oscuro persistentes, navegación lateral compacta y distribución adaptable a escritorio y móvil.
- Grilla y detalle de perfiles con **escala horizontal = vertical (1:1)**, zoom, restablecimiento de ejes y descarga PNG.
- Inspector de banco vinculado a la tabla y a los marcadores; selección por clic/teclado y popup con valores reales, planificados y diferencias de cresta/pata.
- Identidad explícita del banco topográfico (`bench_num_topo`), sin asociar un banco ausente a otro por coincidencia de número.
- Miniatura de ubicación con topografía, perfil activo, vecinos y Norte; consulta ROI para el contexto topográfico del detalle.
- Filtro múltiple por banco y plano de cumplimiento con encuadre de la zona evaluada o de la superficie completa. Los puntajes de los informes se recalculan con los filtros aplicados.
- Perfiles conciliados orientados de cresta a pata y cierre de piso tomado del perfil fuente.

### Desviación horizontal y diagnóstico geométrico

- Medición de **dH a igual cota**, con muestras al 20%, 50% y 80% de la altura física del banco de diseño, desde su pata. Positivo: sobreexcavación; negativo: subexcavación/faltante.
- Mapa horizontal 3D por sector y banco, con pasos longitudinal y vertical configurables (inicialmente 2 m y 1 m). El grupo sin nombre de sector también puede evaluarse.
- Cálculo sobre cortes de las mallas originales. La superficie entre cortes compatibles se interpola; no se extrapola fuera de las secciones configuradas.
- Cruces ausentes o ambiguos conservan su estado y un valor nulo; no se colorean como mediciones válidas. Las rampas con cobertura y cruce único pueden medirse manteniendo su clasificación.
- Diagnósticos por superficie para cortes vacíos, desconectados o ambiguos. La conectividad se analiza después de recortar a la longitud de la sección.
- Recuperación de retrocesos locales hasta el menor valor entre la resolución del perfil y el límite de 0,1 m, mediante un tramo vertical que conserva las cotas y emite `minor_profile_reversal_normalized`. Los pliegues mayores y las ramas siguen rechazándose.
- Compatibilidad con orígenes de sección XY o XYZ finitos; el plano vertical usa XY. Caché de perfiles vinculada a ambas mallas e invalidada al reprocesar; errores de carga con reintento y conservación del gráfico cacheado.

### Perforación, tronadura y estabilidad

- Carga y mapeo de datos de pozos, con confirmación de unidades, convenciones angulares, semántica de cota y altura de banco cuando corresponde.
- Powder Factor volumétrico (kg/m³), másico (g/ton), relación de taco y carga lineal (kg/m), con trazabilidad de fuentes y advertencias.
- Correlación entre pozos y secciones, atribución de fallas y explicaciones mediante reglas; regresión PF–daño y recomendaciones con incertidumbre y condiciones de aplicabilidad. [Motor de recomendaciones](docs/BLAST_ADVISOR.md).
- Motor determinista de energía 3D, cortes en planta/sección, perfil y exportaciones XLSX/NPZ/JSON. Sus contratos y limitaciones científicas se documentan en las [auditorías de Fase 2](INFORME_AUDITORIA_FINAL_FASE_2.md).
- Análisis de estabilidad planar, estimaciones de resistencia con RMR/GSI y alertas geotécnicas. [Auditoría de estabilidad](docs/SLOPE_STABILITY_AUDIT.md).

### Informes y rendimiento web

| Salida | Contenido |
|---|---|
| Excel | Parámetros por banco, comparaciones, indicadores y datos de tronadura |
| Word | Informe ejecutivo, gráficos y plano de cumplimiento |
| PDF | Informe ejecutivo con filtros y plano de cumplimiento |
| DXF | Polilíneas 3D para revisión en CAD |
| ZIP de PNG | Imágenes de secciones |
| Informe IA | Narrativa con contexto de resultados; streaming, copiar y descargar |

El agente de informes está en `core/ai_v2/`: incluye proveedores locales y remotos, configuración y caché. La interfaz renderiza Markdown GFM, tablas y listas a ancho disponible; no ejecuta HTML crudo del informe. [Migración IA v2](docs/MIGRATION_AI_V2.md).

Los gráficos comparten el bundle cartesiano de Plotly y se cargan bajo demanda. La medición local del 30 de septiembre registró una reducción de 68,5% en JavaScript y 66,1% en gzip respecto del bundle anterior; son tamaños de compilación, no tiempos de renderizado. [Detalle de mejoras](docs/MEJORAS_LOCAL.md).

## Cómo se calcula el cumplimiento

Se distinguen los estados por parámetro del puntaje agregado:

| Evaluación | Regla actual |
|---|---|
| Altura y ángulo | `CUMPLE` dentro de la tolerancia; `FUERA DE TOLERANCIA` hasta 1,5× el límite; `NO CUMPLE` sobre ese valor. Las tolerancias negativas/positivas pueden ser distintas. |
| Berma | `CUMPLE` si el ancho real alcanza el mínimo configurado; en caso contrario, `NO CUMPLE`. |
| Puntaje por banco emparejado | Berma **60**, altura **30**, ángulo **10**. Un parámetro aporta sus puntos solo si cumple su tolerancia. |
| Puntaje por perfil | Promedio de sus bancos `MATCH`; cumple desde **70/100**. |
| Puntaje global | Promedio de los perfiles evaluables, cada uno con igual peso. Sin bancos emparejados evaluables, el resumen indica `SIN DATOS`. |

`MISSING`, `EXTRA` y estados desconocidos permanecen explícitos; no se convierten en un emparejamiento ni se incorporan como bancos válidos al promedio. Un perfil puede tener puntaje y también bancos sin pareja: el puntaje no acredita cobertura completa.

La desviación horizontal tiene su propia clasificación en metros: hasta 1 m dentro de tolerancia; hasta 1,8 m menor; hasta 3 m moderada; sobre 3 m severa. **dH no es el puntaje de cumplimiento ni la diferencia de cresta/pata**: se calcula a igual elevación y exige una intersección única.

Las reglas canónicas están en `core/profile_compliance.py`, `core/reconciliation_summary.py` y `core/config.py`.

## Propuesta de cumplimiento guiada

En la rama `feat/tronadura-auditable` se añadió una medición **guiada por diseño** (`core/design_guided_measurement.py`) y, sobre ella, una **propuesta de cumplimiento** (`core/guided_compliance.py`). La propuesta es **aditiva y está en validación**: se muestra al lado de los valores oficiales, que permanecen intactos, y **no reemplaza** los valores oficiales ni las exportaciones oficiales.

La medición guiada clasifica cada banco con estados explícitos (`excavated`, `not_excavated`, `section_truncated`, `unmeasured`, `out_of_profile`, `ambiguous`) e informa pata sólida y piso local, banco desplazado (`bench_offset`) y berma remanente (`berm_remnant_max_m` / `berm_remnant_area_m2`). Cada magnitud propuesta declara su origen (`proposed_height_source`, `proposed_angle_source`, `proposed_crest_source`, `proposed_toe_source`, `proposed_berm_source`: `guided`, `current` o sin valor), con un resumen en `proposed_source` (guiada, actual o mixta).

**Contrato de API:**

| Elemento | Contenido |
|---|---|
| `GET /api/v1/process/proposed-compliance` | Propuesta de cumplimiento con `proposal_status` (`current`, `not_computed` o `partial`), `floor_tolerance_used` y `reprocess_required` |
| `GET /api/v1/process/profiles/{section_id}` | Incluye `benches_design`, la geometría de diseño por banco |

**Dónde verla:** en la web, la tarjeta «Propuesta (en validación)» con tabla oficial/propuesta, el panel por perfil y la capa «Pata guiada y piso» (apagada por defecto); en Streamlit, la pestaña equivalente (`ui/tabs/profiles/proposal.py` + `tab.py`) con dashboard y tabla.

**Reglas aprobadas por el usuario:**

- El banco partido se mide completo.
- El banco no excavado queda fuera del puntaje y se informa como deuda de excavación.
- El piso alto se evalúa aparte con tolerancia de 0,5 m; a 1,5× (0,75 m) queda FUERA DE TOLERANCIA.
- Lo no evaluable nunca vale 0.
- La propuesta se muestra primero, al lado del oficial, y no altera los valores oficiales ni las exportaciones.

Las reglas canónicas de la propuesta están en `core/design_guided_measurement.py` y `core/guided_compliance.py`; el detalle de estado, resultados y pendientes en [HANDOFF.md](docs/HANDOFF.md).

## Flujo de trabajo

<p align="center">
  <img src="./assets/readme/workflow.svg" width="100%" alt="Cargar superficies, generar secciones, extraer bancos, evaluar y exportar">
</p>

1. Cargar diseño y topografía en el mismo sistema de coordenadas; revisar capas y unidades si son DXF.
2. Definir las secciones y sus sectores. Convención minera: X Este, Y Norte, Z Elevación; azimut desde Norte en sentido horario.
3. Revisar umbrales de detección y tolerancias; procesar.
4. Examinar el resumen, plano, perfiles, bancos sin pareja y advertencias. Activar dH para revisar desviaciones a igual cota.
5. Incorporar pozos si corresponde y confirmar su configuración geométrica.
6. Aplicar los filtros y exportar los resultados.

### Capturas de revisiones locales

| Detalle e inspector de banco | Resumen con plano |
|:---:|:---:|
| ![Perfil en tema claro](docs/design/real-profile-light.png) | ![Resumen y plano](docs/design/frontend-options-2026-09-30/resumen-con-plano-claro.png) |

| Mapa de desviación horizontal | Tema oscuro |
|:---:|:---:|
| ![Mapa horizontal 3D](docs/design/real-horizontal-deviation-3d-light.png) | ![Perfil en tema oscuro](docs/design/real-profile-dark.png) |

Estas capturas corresponden a revisiones anteriores a las últimas correcciones del 4 de octubre; no sustituyen su validación visual pendiente.

### Demo

Abrir la [demo en GitHub Pages](https://nibaldox.github.io/conciliacion-geo-v02/) y usar el botón de datos de ejemplo. El despliegue está configurado con frontend estático en Pages y API en Render. La API puede necesitar tiempo para arrancar tras inactividad. En esta revisión de documentación no se comprobó el estado del servicio publicado.

La demo pública limita la subida a 16 MB porque la instancia gratuita de Render tiene 512 MB; los picos medidos y el dimensionamiento recomendado de planes están en [HANDOFF.md](docs/HANDOFF.md#continuación--8-de-noviembre-de-2026-memoria-de-la-demo-pública).

## Instalación y ejecución local

**Requisitos:** Python 3.10+ según `pyproject.toml`, Node.js **22+** según `web/package.json`, npm y Git. La CI principal prueba Python 3.12; el workflow de empaquetado `build.yml` utiliza Python 3.14. Para operaciones que utilizan `rtree`, instalar `libspatialindex-dev` en Linux (`sudo apt install libspatialindex-dev`) o `spatialindex` en macOS (`brew install spatialindex`).

```bash
git clone https://github.com/nibaldox/conciliacion-geo-v02.git
cd conciliacion-geo-v02
python -m venv .venv
```

Activar el entorno con `source .venv/bin/activate` en Linux/macOS o `.\.venv\Scripts\Activate.ps1` en PowerShell.

### API — terminal 1, desde la raíz

```bash
python -m pip install -r requirements-api.txt
python -m pip install -e ".[test]"
python -m uvicorn api.main:app --host 127.0.0.1 --reload --port 8000
```

Para desarrollar sin reutilizar la base de una sesión existente, definir `CONCILIACION_DATA_DIR` **antes** de iniciar la API:

```powershell
$env:CONCILIACION_DATA_DIR = "$PWD/data/web-dev"
python -m uvicorn api.main:app --host 127.0.0.1 --reload --port 8000
```

En Bash: `export CONCILIACION_DATA_DIR="$PWD/data/web-dev"`. Usar un directorio nuevo si `data/web-dev` ya contiene un proyecto que deba preservarse.

### Web — terminal 2

```bash
cd web
npm ci
npm run dev -- --host 127.0.0.1 --port 5173
```

Abrir [http://127.0.0.1:5173/conciliacion-geo-v02/](http://127.0.0.1:5173/conciliacion-geo-v02/). La base predeterminada es `/conciliacion-geo-v02/`; Vite redirige `/api` hacia `localhost:8000`. La API expone [health](http://127.0.0.1:8000/api/v1/health) y [documentación OpenAPI](http://127.0.0.1:8000/docs).

En entornos Bash, `bash dev.sh` inicia API y web juntos. Si ya existe un entorno con `node_modules`, ejecutar los comandos con sus dependencias instaladas; `npm ci` corresponde a instalación limpia y reconstruye esa carpeta.

### CLI y Streamlit

```bash
python cli.py --design diseno.stl --topo topo.stl --config ejemplo_secciones.json
python cli.py --design diseno.stl --topo topo.stl --auto --start "1000,2000" --end "1500,2000" --n 10 --azimuth 0 --length 200
streamlit run app.py
```

Streamlit es la interfaz legacy que el mantenedor usa diariamente. `app.py` y `ui/` están protegidos. Las excepciones documentadas abarcan `ui/modulo_tronadura/` y archivos concretos de la feature DXF de inestabilidades; siguen siendo capas de presentación sin lógica de dominio. Las reglas de colaboración están en [AGENTS.md](AGENTS.md).

**Inestabilidades DXF en Streamlit:** el Paso 1 permite cargar archivos opcionales por banco, visualizar sus huellas y consultar cruces informativos en perfiles, tabla y dashboard. No cambia el cumplimiento ni los informes oficiales; la integración web/API/IA pertenece a una fase posterior. La validación visual con datos reales sigue en curso. Consulte [uso y limitaciones](docs/INESTABILIDADES_DXF.md).

## Arquitectura y API

| Capa | Ubicación | Responsabilidad |
|---|---|---|
| Dominio compartido | `core/` | Geometría, extracción, cumplimiento, tronadura e informes |
| API | `api/` | FastAPI, sesiones y persistencia SQLite; rutas `/api/v1/*` |
| Web activa | `web/` | React 19, Vite 6, TypeScript, Tailwind CSS 4, Cesium, Plotly, three.js, Chart.js |
| UI legacy | `app.py`, `ui/` | Adaptadores Streamlit protegidos |
| Escritorio | `electron/`, `entry_api.py` | Electron + API empaquetada con PyInstaller |
| Pruebas | `tests/`, `web/src/`, `web/tests/`, `web/e2e/` | pytest, Vitest y Playwright |
| Simulador opcional | `openblast/` | Dependencia opcional de sus pruebas específicas |

Las interfaces comparten el dominio; la equivalencia de presentación y exportación debe verificarse en cada cambio. Importar desde `core` los símbolos incluidos en `core/__init__.py::__all__`; usar submódulos para los que no estén reexportados. El wrapper recomendado de perfiles es `build_reconciled_profile_v2`, que retorna `ReconciledProfile`; el retorno de tuplas legacy se mantiene con aviso de deprecación.

La sesión se identifica con `X-Session-ID`. SQLite guarda superficies, secciones, extracciones, resultados y ajustes; es almacenamiento para una máquina. [Arquitectura detallada](ARCHITECTURE.md).

| Ruta | Uso |
|---|---|
| `GET /api/v1/health` | Estado de la API |
| `/api/v1/meshes` | Carga, información, vértices, ROI, contornos y eliminación |
| `POST /api/v1/meshes/dxf/inspect` | Inspección DXF temporal por sesión |
| `POST /api/v1/meshes/dxf/confirm` | Confirmación de capas/unidades e importación |
| `/api/v1/sections` | Creación, importación y edición de secciones |
| `/api/v1/process` | Procesamiento y resultados |
| `GET /api/v1/process/profiles/{section_id}` | Perfiles crudos, conciliados y diagnósticos |
| `GET /api/v1/meshes/{topo_id}/horizontal-deviation` | Mapa horizontal con estados y procedencia |
| `/api/v1/blast`, `/api/v1/mapping` | Pozos y mapeo de columnas |
| `/api/v1/blast/simulations` | Simulación determinista y consultas/exportaciones |
| `/api/v1/export` | Excel, Word, PDF, DXF, imágenes y diagnósticos de tronadura |
| `/api/v1/settings`, `/api/v1/ai` | Parámetros e informes IA |

Consultar OpenAPI para métodos, cuerpos y parámetros completos.

## Configuración

Los defaults de detección, tolerancias y física están en las dataclasses congeladas de `core/config.py`. Los formularios y ajustes de sesión permiten modificarlos en los bordes de la aplicación.

| Variable | Propósito |
|---|---|
| `CONCILIACION_DATA_DIR` | Directorio de datos de la API |
| `CONCILIACION_CORS_ORIGINS` | Orígenes permitidos separados por comas |
| `CONCILIACION_MAX_UPLOAD_MB` | Límite de subida en MiB, leído por `core/config.py` (`DEFAULTS.max_upload_mb`, 500 por defecto); la demo gratuita lo fija en 16 — ver [HANDOFF.md](docs/HANDOFF.md#continuación--8-de-noviembre-de-2026-memoria-de-la-demo-pública) |
| `CONCILIACION_RATE_LIMIT_ENABLED`, `CONCILIACION_RATE_LIMIT_PER_MIN` | Activación y límite de solicitudes |
| `CONCILIACION_LOG_LEVEL`, `CONCILIACION_LOG_FORMAT` | Nivel y formato de logs |
| `CONCILIACION_WORKERS` | Configuración de workers |
| `CONCILIACION_MESH_CACHE_MB` | Presupuesto en MiB de la caché compartida de payloads de mallas (`api/byte_cache.py`); 512 por defecto, valores inválidos caen al default |
| `CONCILIACION_BLAST_CONCURRENCY` | Cálculos pesados de `/blast/*` que pueden ejecutarse a la vez (semáforo `run_blast_limited`); 2 por defecto, el resto hace cola |
| `MALLOC_ARENA_MAX` | Arenas glibc; fijado a `2` en Docker, `render.yaml`, `dev.sh` y el sidecar de Electron. No lo lee Python |
| `CONCILIACION_USE_SUPABASE`, `CONCILIACION_USE_R2`, `CONCILIACION_AUTH_REQUIRED` | Flags opt-in; no acreditan por sí solos una integración operativa |
| `VITE_BASE` | Base web; `/conciliacion-geo-v02/` por defecto, `/` para portable |
| `VITE_API_URL` | Base API usada por el cliente; `/api/v1` para proxy local/portable |
| `VITE_PWA` | `false` desactiva PWA/service worker; obligatorio para portable |
| `VITE_USE_NATIVE_WATCH` | Activa watcher nativo en lugar de polling |
| `SENTRY_DSN`, `VITE_SENTRY_DSN`, `VITE_ANALYTICS_URL` | Observabilidad opcional |

La configuración IA usa `AI_V2_*` en `core/ai_v2/config.py`; consultar el registro de proveedores para sus claves y modelos. No hacen falta credenciales IA para procesar geometría o exportar informes deterministas.

Hay discrepancias pendientes entre configuración y código: prefijos de variables de Render, base API publicada y rutas de artefactos de release. Están detalladas en [HANDOFF.md](docs/HANDOFF.md#inconsistencias-de-configuración-para-revisar); no se corrigieron ni se verificó un despliegue en esta tarea.

## Pruebas y estado de validación

Desde la raíz, con el entorno Python activado:

```bash
python -m pytest tests/ -v --tb=short --ignore=tests/test_openblast.py
python -X utf8 test_pipeline.py
```

Desde `web/`:

```bash
UV_NO_SYNC=1 npm run test:coverage
npm run test:domain -- --coverage
npx tsc -b
npm run lint
npm run build
npx playwright test
```

La cobertura del dominio `src/components/results/ProfileView/domain/**` se exige al **100%** en sentencias, ramas, funciones y líneas. Playwright tiene configuración de servidores en `web/playwright.config.ts` y puede reutilizar servidores existentes; para QA usar datos y sesiones aislados. La configuración Edge `playwright.horizontal.config.ts` presupone un frontend en 5174 y no lo inicia.

El 2 de noviembre de 2026, la suite frontend pasó **759 pruebas en 84 archivos** con Node 22.23.1 y cobertura del dominio de perfiles del 100 %. TypeScript, ESLint y build con PWA también aprobaron. La comprobación visual de la tanda UI se hizo en escritorio con datos demo; quedan pendientes móvil, datos reales y Playwright.

Tras las tandas de lectura de perfiles y dashboard se agregaron pruebas. La última suite completa terminó con **763 aprobadas y 4 fallos** en 84 archivos: los fallos corresponden a los dos archivos fullstack de tronadura, con timeouts de subprocesos o status null en un entorno restringido. Excluyéndolos pasaron **762 pruebas en 82 archivos**, con cobertura del dominio de perfiles del 100 %. También aprobaron TypeScript, ESLint dirigido y build con PWA.

La investigación posterior reprodujo una restricción de loopback del entorno de pruebas anterior. Tras las últimas correcciones, la suite completa pasó en una sesión con loopback permitido: **772 pruebas en 84 archivos**, con cobertura del dominio de perfiles del 100 %.

En la continuación de interfaz, una ejecución posterior tuvo 778 pruebas aprobadas y dos timeouts en tronadura. El reintento con `--maxWorkers=2` pasó **780 pruebas en 85 archivos**, con cobertura del dominio de perfiles del 100 %.

El 3 de noviembre se añadieron pruebas de selección y filtros de perfil; la suite completa no se repitió tras ese cambio. Pasaron 72 pruebas focalizadas de perfil y mapeo y, después de añadir un caso de transición, el archivo de selección pasó 16/16; también aprobaron TypeScript, ESLint dirigido y build PWA.

Tras el rediseño inicial de informes, se ejecutaron **167 pruebas** de datos, gráficos, Word, PDF y exportación, usando pypdf del runtime incluido para verificar extracción del PDF. La revisión visual cubrió un PDF sintético; la paginación de Word y la validación con datos reales siguen pendientes.

### Verificación local — 3 de diciembre de 2026

Rama `deploy/r16-topo-local`, con r19 (`f34d970`) desplegada en el N100; no es validación con datos reales de pozos.

| Validación | Resultado ejecutado | Alcance |
|---|---|---|
| Backend | 7.496 aprobadas, 17 omitidas, 1 fallo de entorno | Suite completa sobre `40ca4fa`; Python 3.14; `MemoryMax=6G` sin swap; `pytest tests/ -q --ignore=tests/test_openblast.py`. El fallo es `tests/test_r8_report_time.py` por un módulo ausente en el `.venv` del worktree (7/7 con el `.venv` principal). Sobre `f34d970`, subconjunto blast/mapping/column/tronadura: 1.153 aprobadas y 2 omitidas. `test_pipeline.py` OK |
| Frontend | 3.826 aprobadas, 7 omitidas en 275 archivos | vitest |
| TypeScript / ESLint / build | Aprobados | `npx tsc -b`; ESLint con la advertencia preexistente en `e2e/blast-colors.spec.ts`; `npm run build` OK |
| Navegador | Pozos coloreados por kg; ejes legibles; scroll de importación verificado en 1600×1000 y 1366×760 | Playwright sobre copia local de r19 con 630 pozos sintéticos |

### Verificación local — 15 de noviembre de 2026

Ola 2 del agente de IA en la rama `feat/ai-agent-wave2`; no es validación con el modelo en vivo.

| Validación | Resultado ejecutado | Alcance |
|---|---|---|
| Backend | 4.960 aprobadas, 2 omitidas | Python 3.14; `MemoryMax=6G` sin swap; `pytest tests/ -q --ignore=tests/test_openblast.py`; `test_pipeline.py` OK |
| Frontend | 1.754 aprobadas en 152 archivos | vitest |
| TypeScript / ESLint / build | Aprobados | `npx tsc -b`; ESLint con la advertencia preexistente en `e2e/blast-colors.spec.ts`; `npm run build` OK |

### Verificación local — 8 de noviembre de 2026

Cierre técnico de la rama `feat/tronadura-auditable` (olas correctivas de Tronadura auditables, medición guiada por diseño y propuesta de cumplimiento en validación). Los números de la propuesta provienen de una copia reprocesada de la sesión real `c83435ee`, no de la base del usuario. **No es validación operacional.**

| Validación | Resultado ejecutado | Alcance |
|---|---|---|
| Backend | 3.265 aprobadas, 7 omitidas | Python 3.14; `MemoryMax=6G` sin swap; `pytest tests/ -q --ignore=tests/test_openblast.py --skip-electron`; `test_pipeline.py` OK |
| Frontend | 1.385 pruebas aprobadas en 124 archivos | Cobertura del dominio ProfileView/domain 100 % (184 pruebas) |
| TypeScript / ESLint / build | Aprobados | `npx tsc -b`; ESLint con la única advertencia preexistente en `e2e/blast-colors.spec.ts`; `npm run build` OK |

Dos revisiones adversariales del delta con dictamen APPROVE (36/36 y 17/17 verificaciones); los hallazgos M/L/OBS quedaron cerrados. Estado, resultados numéricos y pendientes en [HANDOFF.md](docs/HANDOFF.md).

### Verificación local — 5 de noviembre de 2026

Cierre técnico de la entrega 1 de tronadura (entrada y contexto temporal) y de la entrega de colores y espacio de trabajo de Tronadura, sobre datos sintéticos y aislados y una copia QA de 11.184 pozos. Los totales de la tabla incluyen ambas entregas. **No es validación operacional**: faltan datos reales confirmados, CRS/datum y rendimiento con 20.939 pozos.

| Validación | Resultado ejecutado | Alcance |
|---|---|---|
| Backend | 2.807 aprobadas, 10 omitidas, 12 advertencias; total 2.817 | Python 3.14.6; `MemoryMax=6G` sin swap; comandos `--ignore=tests/test_openblast.py --skip-electron --benchmark-skip-slow` (log `T14-final/backend.xml`). Una línea base de 3 GiB terminó por falta de memoria y no cuenta |
| Frontend | 1.178 aprobadas en 100 archivos (también tras el último ajuste de la entrega de colores) | Node 22.23.0; dominio de perfiles 100 % (226/226 sentencias, 261/261 ramas, 54/54 funciones, 194/194 líneas) |
| ESLint / build | Aprobados | ESLint completo (una advertencia de variable no usada en el spec E2E) y build web con PWA (30 entradas precache) |
| Playwright GPU (colores de Tronadura) | 4/4 aprobadas | Capa real en React Three Fiber: color de dato, cambio de paleta, collar neutro y halo de selección; requiere `BLAST_COLORS_CHROME_PATH=/usr/sbin/google-chrome-stable` y Vite en 5173 |
| Browser QA sintético | 2 casos × 22 comprobaciones aprobadas | Escritorio 1280 y móvil 390; componente real aislado, hook y API real; 0 errores de página; sin desbordamiento; datos sintéticos QA |

La suite frontend, el build y el lint se repitieron al cerrar la entrega de colores y espacio de trabajo y aprobaron (1.178/1.178). Evidencias en `data/qa-tronadura-20261105/` y `data/qa-blast-workspace-20261105/` (ignoradas por Git). Detalles y límites en [HANDOFF.md](docs/HANDOFF.md).

### Verificación local — 24 de octubre de 2026

| Validación | Resultado ejecutado | Alcance |
|---|---|---|
| Backend | 2.627 aprobadas, 8 omitidas, 12 advertencias | Python 3.11; sin OpenBlast, con `--skip-electron --benchmark-skip-slow`; datos aislados y límite de memoria de 3 GiB |
| Frontend | 748 aprobadas en 83 archivos | Node 22.23.3; suite completa con cobertura y dominio obligatorio al 100% |
| TypeScript / ESLint / build | Aprobados | `tsc -b --force`, ESLint completo y build web con PWA |
| Regresiones precommit de exportación | 35/35 aprobadas | Exclusión explícita de pozos en Word/PDF y cabecera Excel que no anuncia filtros ignorados |

Estas verificaciones preparan la publicación del trabajo existente; no certifican una release ni el cierre visual/de rendimiento de los nuevos informes. No se repitió Playwright ni se verificó un despliegue. Pendientes y evidencia local en [HANDOFF.md](docs/HANDOFF.md).

### Verificación local — 16–17 de octubre de 2026

| Validación | Resultado ejecutado | Alcance |
|---|---|---|
| Backend | 2.487 aprobadas, 8 omitidas, 11 advertencias | Sin OpenBlast, con `--skip-electron --benchmark-skip-slow`; datos de QA aislados |
| Frontend, bloque 1 | 585 aprobadas en 66 archivos | Suite completa con cobertura; Node 22 |
| Frontend, tras T01 de selección continua | 589 aprobadas en 67 archivos | Incluye 4 pruebas contractuales nuevas; typecheck real, lint y build aprobados; todavía no cambia la interacción del visor |
| Frontend, tras T02 de selección continua | 605 aprobadas en 68 archivos | Anclas y proyección sobre segmentos originales, dos revisiones PASS; typecheck real, lint y build con PWA aprobados; todavía sin consumidores en el visor |
| Frontend, tras T03–T05 | 644 aprobadas en 71 archivos | Recorte, picking CSS y estado puro verificados; 59 pruebas combinadas de selección, typecheck, lint y build aprobados; aún sin migrar consumidores del visor |
| Frontend, tras T06 | 663 aprobadas en 74 archivos | Integración de anclas y payload XY; éxito tardío protegido y no-ops verificados; typecheck, lint, build y revisiones aprobados; clics reales pendientes |
| Frontend, tras T07 | 677 aprobadas en 75 archivos | Resolver de escena y captura adaptativa conectados; 3/3 probes de oclusión/overflow, typecheck, lint, build y revisión aprobados; clics reales pendientes |
| Frontend, tras T08 | 682 aprobadas en 75 archivos | Preview con buffer fijo e invalidación por pose/proyección/viewport, sin alterar anclas; typecheck, lint, build y revisión del delta aprobados; QA de pantalla pendiente |
| Frontend, tras T09 | 690 aprobadas en 76 archivos | Recorrido recortado y extremos etiquetados; identidad parcial y offsets CSS verificados; dominio obligatorio 100%, typecheck/lint/build y revisión del delta aprobados; picking real pendiente |
| Frontend, tras T10 | 704 aprobadas en 77 archivos | Resumen continuo, restablecer/Escape y borradores numéricos; dominio obligatorio 100%, typecheck/lint/build y dos revisiones aprobados; picking real pendiente |
| Dominio de perfiles | 100% en sentencias, ramas, funciones y líneas | Umbral obligatorio aprobado |
| TypeScript / ESLint / build | Aprobados | `tsc -b --force`, ESLint completo y build web con PWA |
| Pipeline sintético | Aprobado; Excel y Word generados | Arnés en memoria que redirige sus cuatro rutas literales `/tmp` a scratch, sin modificar el script |
| Smoke de navegador | 21/21 comprobaciones y 6/6 adicionales del coordinador aprobadas | Chromium escritorio/móvil, API real y datos sintéticos; filtros, histogramas, tabla y guardado de tolerancias |

El smoke inicializa la navegación al dashboard programáticamente y no sustituye el E2E completo de carga manual ni la validación con archivos reales del usuario. Estas pruebas locales no acreditan un despliegue, una release ni la suite completa de Playwright. Evidencias y límites en [HANDOFF.md](docs/HANDOFF.md).

### Evidencia histórica anterior

| Validación | Último resultado documentado | Alcance |
|---|---|---|
| Backend completo, 3 oct. | 2.307 recopiladas: 2.301 aprobadas, 5 omitidas y 1 fallo inicial | El fallo de ambigüedad del heatmap se corrigió y sus pruebas focalizadas aprobaron. **No consta otra suite completa tras ese arreglo y los cambios del 4 oct.** |
| Frontend completo, 4 oct. | 471 aprobadas en 54 archivos | Anterior a las últimas correcciones de recuperación de perfiles |
| Dominio de perfiles, 4 oct. | 122 aprobadas; cobertura 100% | Resultado histórico con cobertura, no recuento actual certificado |
| Últimos arreglos, 4 oct. | Cutter 36; API/recarga/heatmap 3; ProfileView 7 aprobadas | Pruebas focalizadas; TypeScript y ESLint dirigido correctos |
| Mapa con orígenes XYZ, 4 oct. | Heatmap 10/10; consulta real HTTP 200 | Payload comprobado; inspección visual final pendiente |
| Pipeline sintético, 3 oct. | Aprobado | Ejecutado con Python `-X utf8` |

Los conteos cambian al agregar pruebas. La tabla histórica conserva los límites de esas corridas; no reemplaza la verificación local del bloque indicada arriba. El registro histórico completo está en [CONTINUAR_LOCAL.md](docs/CONTINUAR_LOCAL.md).

## Despliegue y portable

### Web y CI

- `ci.yml`: pytest y pipeline con Python 3.12; typecheck, **ESLint**, **Vitest con cobertura** y build web con Node 22; build Docker en main y smoke Docker Compose. No ejecuta Playwright.
- `deploy-frontend.yml`: despliega a Pages por cambios web en main o ejecución manual, configura la API de Render y copia `index.html` a `404.html` para fallback SPA. Base configurable con `VITE_BASE`.
- `build.yml`: Python 3.14/Node 22, build web sin PWA, pruebas backend y Electron, PyInstaller, smoke del sidecar y artefactos Linux/AppImage.
- `build-portable.yml`: ejecución manual, matriz Windows/Linux y publicación de release. Despacharlo tiene efectos de publicación.
- `release.yml`: tags `v*`, build Linux y release en borrador. Revisar sus rutas de artefactos contra `electron/builder.config.js` antes de una release.
- `deploy.yml`: scaffold manual; no acredita un despliegue SSH implementado.

La configuración de Render usa SQLite efímero; los datos pueden perderse al reiniciar el servicio. PWA cachea activos del frontend y excluye Cesium y el bundle Plotly del precache; los cálculos siguen requiriendo API.

### Escritorio

La distribución combina frontend, sidecar FastAPI y Electron. El empaquetado configurado produce una carpeta Windows x64 (`win-unpacked`, distribuible como ZIP) o AppImage Linux; también existen EXE locales específicos de revisiones previas. **No hay un portable final con todas las correcciones del 4 de octubre.**

Cuando se retome el empaquetado, la secuencia es: frontend sin PWA → PyInstaller → Electron. Desde PowerShell, en la raíz:

```powershell
$env:VITE_PWA = "false"
$env:VITE_BASE = "/"
$env:VITE_API_URL = "/api/v1"
npm --prefix web run build
python -m PyInstaller --clean --noconfirm conciliacion-api.spec
npm --prefix electron ci
npm --prefix electron run build:windows
```

En Bash, definir las mismas variables con `export` y usar `npm --prefix electron run build:linux` para Linux. Estas variables son de compilación; cambiarlas después no modifica los bundles. PyInstaller debe estar instalado para esa fase. El sidecar se genera en modo onedir, sin UPX: `dist/conciliacion-api/conciliacion-api.exe` en Windows o `dist/conciliacion-api/conciliacion-api` en Linux, junto con `_internal/`. Electron copia la carpeta completa a `resources/conciliacion-api/`.

El sidecar escucha por defecto en `127.0.0.1:57890`; los datos portable quedan en `%APPDATA%/conciliacion` en Windows o `$XDG_DATA_HOME/conciliacion` (fallback `~/.local/share/conciliacion`) en Linux. No incluir bases del usuario en el paquete. [Guía de build](docs/BUILD.md) y [uso portable](docs/PORTABLE.md) contienen contexto histórico: contrastar sus instrucciones con los workflows y configuración actuales.

## Limitaciones y solución de problemas

- **STL rechazado:** comprobar el límite de 250 MiB del cargador y el límite HTTP por separado. El mensaje de la API se muestra en la interfaz; un rechazo conserva la superficie anterior.
- **DXF sin superficie:** curvas de nivel, puntos, contornos, proxies y sólidos CAD no se convierten automáticamente a terreno. Exportar una superficie triangulada. Capas y unidades desconocidas requieren selección explícita; la inspección caduca en 15 minutos.
- **Coordenadas incompatibles:** la aplicación no infiere ni reproyecta el CRS; ambas superficies deben compartir sistema y unidades.
- **Perfil vacío o advertencias:** revisar extensión de la sección y geometría de corte. No deducir ausencia global de topografía a partir de un banco `MISSING`; inspeccionar el perfil crudo y sus avisos.
- **Resultados antiguos en grilla:** el reproceso invalida perfiles; tras actualizar código, recargar la página y reprocesar solo la sesión elegida. Un health correcto no prueba que el proceso use el código más reciente.
- **Mapa horizontal incompleto:** necesita dos cortes compatibles; celdas sin cruce único permanecen sin medir. Un HTTP 200 no verifica la presentación del overlay.
- **Bermas/rampas:** el filtrado de bermas mayores de 50 m y la detección parcial de rampas requieren revisión con la geometría real; la hoja Rampas puede necesitar datos manuales.
- **Datos de tronadura incompletos:** no asumir altura de banco de 15 m ni explosivo ANFO. Conservar estados, fuentes y advertencias; bloquear cálculos dependientes cuando falta confirmación.
- **OpenBlast no instalado:** omitir `tests/test_openblast.py` como hace la CI principal; su dependencia es opcional.
- **Rollup nativo ausente:** comprobar las dependencias opcionales de `web/package.json` para la plataforma. Reparar con npm y una versión compatible con el lockfile; no mezclar gestores en un `node_modules` existente.
- **Python/npm fuera de PATH:** activar `.venv`; en Codex, localizar el runtime disponible antes de reinstalar dependencias. El pipeline usa `-X utf8` para evitar errores de consola CP1252 en Windows.
- **Puerto ocupado:** identificar el proceso y su propietario antes de cerrar nada. Para QA usar directorios y puertos aislados; no cerrar una instancia del usuario para liberar el puerto.

## Documentación y continuidad

| Documento | Para qué leerlo |
|---|---|
| [AGENTS.md](AGENTS.md) | Reglas de edición, API pública, convenciones y zonas protegidas |
| [HANDOFF.md](docs/HANDOFF.md) | Punto de entrada para el siguiente agente: estado, archivos, pendientes y criterios de aceptación |
| [CONTINUAR_LOCAL.md](docs/CONTINUAR_LOCAL.md) | Bitácora de sesiones, pruebas y artefactos; leer por fecha, no solo desde el encabezado |
| [MEJORAS_LOCAL.md](docs/MEJORAS_LOCAL.md) | Historial de ajustes de interfaz y optimización Plotly |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Capas, persistencia y flujo de datos |
| [DXF_SUPERFICIES.md](docs/DXF_SUPERFICIES.md) | Entidades, capas, unidades y restricciones DXF |
| [MIGRATION_AI_V2.md](docs/MIGRATION_AI_V2.md) | Migración del agente de informes |
| [Auditoría Fase 2](INFORME_AUDITORIA_FINAL_FASE_2.md) | Contratos del motor 3D, evidencia y límites científicos |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Desarrollo y contribuciones, sujeto a las restricciones vigentes de AGENTS.md |

## Contribuir

Preservar la API pública de `core/`, mantener dominio fuera de los adaptadores y respetar la protección de Streamlit. Añadir textos de interfaz en **ambos** locales (`es.json` y `en.json`), usar unidades explícitas y tokens del tema, y verificar pruebas acordes al cambio. Los commits siguen la convención `feat:`, `fix:`, `refactor:`, `test:`, `docs:` o `chore:`, sin atribución de IA ni `Co-Authored-By`.

## Licencia y mantenedor

[MIT](LICENSE). Mantenedor: **Nibaldo Aviles**, [@nibaldox](https://github.com/nibaldox).
