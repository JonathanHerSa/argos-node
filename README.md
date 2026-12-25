# @t3zcadev/argos-node

Manda errores, rendimiento, consultas lentas, seguridad y trazas de una app de Node (18 o más) a Argos. Sin
dependencias. Sin `ARGOS_URL` y `ARGOS_INGEST_TOKEN` no hace nada, y nunca interrumpe la app.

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

## Qué no sale

Valores de las consultas, URLs reales, cuerpos, cabeceras, correos, tokens ni números de tarjeta. Los errores y
las consultas lentas se limitan a 30 por minuto cada uno.

## Opciones

| Opción | Por defecto |
|---|---|
| `url`, `token`, `release` | `ARGOS_URL`, `ARGOS_INGEST_TOKEN`, `ARGOS_RELEASE` |
| `slowQueryMs` | 1000 |
| `slowTraceMs` | 500 |
| `traceSampleRate` | 0.05 |
| `flushMs` | 60000 |

## Licencia

[MPL-2.0](LICENSE).
