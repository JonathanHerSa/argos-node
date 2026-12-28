# @t3zcadev/argos-node

Manda errores, rendimiento, consultas lentas, seguridad, trazas y métricas propias de una app de Node (18 o más) a Argos. Sin
dependencias. Sin `ARGOS_URL` y `ARGOS_INGEST_TOKEN` no hace nada, y nunca interrumpe la app.

## Instalación

```bash
npm install https://github.com/JonathanHerSa/argos-node/archive/refs/tags/v0.6.0.tar.gz
```

La dirección del archivo funciona también en imágenes sin git, como `node:slim`.

## Uso con Express o Nest

```js
import { createArgos } from '@t3zcadev/argos-node';

export const argos = createArgos({ platform: 'nestjs' });

app.use(argos.middleware());        // antes de las rutas
// ...rutas...
app.use(argos.errorHandler());      // después de las rutas (Express)

globalThis.fetch = argos.instrumentFetch();           // llamadas salientes en las trazas
argos.query(sql, milliseconds, 'mysql');              // desde el logger de tu ORM
argos.captureError(error, { statusCode: 500 });       // desde un filtro de excepciones de Nest
await argos.flush();                                  // antes de terminar el proceso
```

En Nest, `errorHandler()` no ve las excepciones: llama a `captureError` desde tu filtro global.

## Uso con Next.js

En `instrumentation.ts`, para los errores del servidor:

```ts
export async function onRequestError(error, request, context) {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { createArgos } = await import('@t3zcadev/argos-node');
  const argos = createArgos({ platform: 'nextjs', flushMs: 0 });
  argos.captureError(error, { route: context.routePath, method: request.method, statusCode: 500 });
  await argos.flush();
}
```

## Métricas propias

```js
argos.count('pedidos.creados');                          // suma; el valor por omisión es 1
argos.gauge('cola.pendientes', 12, { cola: 'correo' });  // se queda con el último valor
argos.timing('pdf.generar', milliseconds);               // pdf.generar.count, .p50 y .p95 (ms)
```

Se acumulan en memoria y salen con `flush()` (cada `flushMs`, 60 segundos). Los percentiles son de lo medido en esa
ventana por ese proceso, sobre una muestra de hasta 1000 valores; Argos promedia los de varias instancias.

- El nombre empieza con letra y solo lleva letras ASCII, números, `_`, `.`, `-` y `/` (hasta 120; en `timing`, 114).
  Lo que no cumpla se descarta.
- Las etiquetas son texto, número o booleano, hasta 8. Úsalas con pocos valores posibles, nunca ids ni correos.
- Hasta 100 series distintas (nombre y etiquetas) por ventana; las demás se descartan. Argos además limita las series
  por sistema.
- Con `flushMs: 0` (como en el ejemplo de Next.js) no salen hasta que llames `flush()`.

## Tareas programadas

```js
await argos.job('purga', () => purgar(), { schedule: '0 3 * * *', timezone: 'America/Mexico_City' });
```

Argos abre un incidente si la tarea falla o si no avisa a tiempo. Las peticiones de Cloud Scheduler se reportan solas como `METHOD /ruta` (su horario se define en Argos). `jobs: false` lo apaga. Requiere Argos con `/ingest/jobs`.

## Qué no sale

Valores de las consultas, URLs reales, cuerpos, cabeceras, correos, tokens ni números de tarjeta. Los errores y
las consultas lentas se limitan a 30 por minuto cada uno.

## Opciones

| Opción | Por defecto |
|---|---|
| `url`, `token`, `release` | `ARGOS_URL`, `ARGOS_INGEST_TOKEN`, `ARGOS_RELEASE` |
| `slowQueryMs` | 1000 |
| `backgroundSlowQueries` (también las lentas fuera de una petición o de `job()`; apagado donde el CPU se pausa entre peticiones) | `false` |
| `slowTraceMs` | 500 |
| `traceSampleRate` (en porcentajes enteros; se decide por el `traceId`) | 0.05 |
| `flushMs` | 60000 |
| `reportUnauthorized` (manda también los 401) | `false` |
| `performanceSummary`, `securityEvents` | `true`; ponlos en `false` si otro emisor ya los manda y solo quieres trazas |

## Licencia

[MPL-2.0](LICENSE).

## Desde 0.3.0

- **Logs:** `argos.log('warn', mensaje, contexto)`, o en Nest `app.useLogger(new (argos.loggerFrom(ConsoleLogger))())`. Salen en lotes.
- **Reintento:** lo que Argos no recibe se guarda en memoria (hasta 100 envíos) y sale con el siguiente que funcione o con `flush()`; el motivo queda en los logs de Argos.
- **Reglas propias de seguridad:** `classify({ request, response, route })` devuelve el evento o `undefined` y reemplaza la regla de 401/403.
- **Apagar y limitar:** `errors`, `performanceSummary`, `securityEvents`, `errorsPerMinute`, `slowQueriesPerMinute`, `perfSampleRate`.
- Llame `await argos.flush()` antes de que termine el proceso.

## Desde 0.5.0

- **Contexto de traza W3C:** una petición con `traceparent` válido continúa esa traza; las llamadas de `instrumentFetch()` hechas durante la petición lo envían (sin pisar el que pongas tú).
- **Correlación:** los errores llevan `traceId` y los logs `traceId` y `spanId`. Requiere Argos con `traceId` en `/ingest/errors`.
- **Muestreo:** es el mismo en todos los servicios con igual `traceSampleRate`; las peticiones fallidas o lentas se mandan siempre.

## Desde 0.6.0

- **Métricas propias:** `count`, `gauge` y `timing`. Requiere Argos con `/ingest/metrics`.
