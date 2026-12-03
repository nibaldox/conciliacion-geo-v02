# Inestabilidades DXF por banco en Streamlit

Funcionalidad informativa en validación, no certificación geotécnica ni cálculo de factor de seguridad. Permite superponer huellas externas y relacionarlas con filas banco-sección, sin cambiar el cumplimiento ni las exportaciones oficiales. La integración web, API e IA corresponde a la Fase B y está pendiente.

## Uso

1. En el **Paso 1**, cargue opcionalmente uno o varios DXF de inestabilidades, normalmente uno por banco. La previsualización muestra fase, mallas inferidas del nombre, unidades, número de polígonos, área y rango de cotas, además de avisos. Por ejemplo, `M18_M19` identifica las mallas 18 y 19; confirme los datos antes de aplicar.
2. Si el DXF no declara unidades, seleccione m, mm, cm, ft o in. La cota de banco detectada es editable; si no se detecta puede introducirla manualmente. Revise avisos de entidades omitidas o geometría reparada.
3. Pulse **Aplicar inestabilidades**. La selección completa se aplica atómicamente: errores, falta de unidades, ausencia de polígonos utilizables, nombres base duplicados o contenido duplicado impiden aplicarla. **Quitar inestabilidades** elimina la selección aplicada. Tras actualizar al importador `instability-dxf.v2`, vuelva a importar y aplicar los DXF de la sesión anterior.
4. Las capas aparecen en las visualizaciones Plotly 3D y de contorno del Paso 1 y en el dashboard; contrólelas desde la leyenda. En perfiles, la casilla **Mostrar inestabilidades en perfiles** controla solo esa vista y su preferencia persiste durante la sesión, incluso al navegar. No controla las otras capas.
5. Tras procesar secciones, la tabla muestra por fila banco-sección **Sí** (cruce), **No** (evaluada sin cruce) o **—** (no evaluada); puede filtrar filas afectadas. Los IDs y el traslape aportan detalle. El dashboard muestra archivos, polígonos, suma de áreas de huellas, secciones cruzadas, filas afectadas/evaluadas, scores medios y polígonos sin secciones. El área es suma de huellas, no necesariamente su unión. Los conteos incluyen las filas evaluables `MATCH`, `MISSING` y `EXTRA`; los scores medios usan solo filas `MATCH` con score disponible. Una fila `MISSING` puede evaluarse con geometría de diseño: un cruce indica coincidencia con ese diseño, **no confirma existencia de material real**.

Los archivos y resultados se mantienen en el estado de la sesión Streamlit, no como persistencia de proyecto en disco; sesiones Streamlit separadas no comparten ese estado. Al terminar o reiniciar la sesión puede ser necesario volver a cargar y aplicar los archivos.

## Interpretación y límites geométricos

- Se importan polilíneas 2D y 3D cerradas, incluso con cierre mediante vértice duplicado. Las 2D se transforman desde OCS/elevación a coordenadas WCS; se conservan coordenadas de doble precisión. Las entidades no admitidas y las polilíneas abiertas se omiten con aviso.
- Se reparan polígonos inválidos en planta con `make_valid` y se avisa; se conservan los lóbulos significativos. Se descartan áreas menores de 0,01 m². Polígonos masivamente autointersectados pueden tardar en repararse: si tarda, limpie la geometría CAD de origen. No hay un límite general de tiempo garantizado.
- El traslape de una fila es la longitud de la **unión** de los intervalos sobre la cara, no la suma de polígonos solapados; se conservan los identificadores de todos los cruces válidos.
- La banda del perfil combina cobertura en XY con el rango Z **global** del polígono. No es un corte 3D local ni una superficie reconstruida; puede quedar fuera de los ejes oficiales o recortarse, lo que se indica en el gráfico. El cruce vertical exige un traslape superior a 0,5 m.
- Una huella plana no proporciona espesor vertical. Si alcanza una fila sin otro cruce 3D válido, queda no evaluable (**—**), no se interpreta como ausencia; se generan avisos. Una inestabilidad sin secciones cruzadas tampoco se considera inexistente: puede quedar entre secciones.

## Estado de validación

El coordinador verificó en navegador real dos DXF (9 polígonos) con STL F12 y F9, sin versionar datos privados. En F12 procesó tres secciones de control (31 filas, 2 afectadas mediante geometría de diseño `MISSING`, sin confirmar material real); en F9, una sección (8 filas, ninguna afectada en esa sección) mostró una banda real de 2930–2945,23 m. Se observaron dashboard, plano y perfil; el plano mostró 18 trazas de inestabilidades y una leyenda. Las seis hojas del Excel core real fueron idénticas celda a celda antes y después del cruce, con filas oficiales intactas.

La suite final dio 4809 aprobadas, 9 omitidas y 15 advertencias; UI+dominio, 727 aprobadas. Esta es una validación técnica acotada, no certificación operacional: quedan pendientes la **validación del usuario**, la confirmación de los pares STL y la Fase B web/API/IA. El estado de pruebas y continuidad está en [HANDOFF.md](HANDOFF.md).
