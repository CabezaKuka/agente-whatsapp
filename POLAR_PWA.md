# Polar para optiMAX Taller (PWA): tarjeta y Google Pay

Módulo aparte de `POLAR.md` (optiMAX PC y SignForge). No edita `pagos_polar.js` ni sus tablas: usa su propio producto, su propio webhook (con su propio secreto), la tabla `polar_pwa_ordenes` y las tablas de licencias de la PWA (`pwa_cuentas`, `pwa_equipos`, `pwa_ordenes`).

## Cómo funciona

1. La PWA consulta `GET /pwa/polar/disponible`. Si responde `disponible: true`, muestra «Tarjeta / Google Pay» con el precio.
2. `POST /pwa/polar/checkout {codigo}` crea una orden `polar` en `pwa_ordenes` y un checkout en Polar con `metadata.pwa_orden`. La PWA abre la URL que devuelve.
3. Polar avisa a `POST /pwa/polar/webhook` (`order.paid`). El bot **no confía en el aviso**: consulta el checkout en la API de Polar y verifica producto, moneda, importes, impuestos y descuento. Si todo coincide, crea la cuenta del comprador y anota el equipo, en una sola transacción. La orden queda `aprobada` sin intervención.
4. La PWA consulta `POST /pwa/polar/estado {token}` (mismo resultado que `/pwa/compra/estado`). Si el webhook no llegó, el bot le pregunta a Polar (a lo sumo cada 30 s por orden) y completa la activación.
5. `order.refunded` (reembolso **total**) da de baja la cuenta; un reembolso parcial se ignora y queda en el log. Si el mismo email tiene otra compra vigente, solo se baja el equipo reembolsado.

La cuenta del comprador se identifica por su email (`email:…`), no por WhatsApp. Máximo 2 equipos por cuenta, igual que las demás compras. Los eventos de optiMAX PC y SignForge llegan al endpoint nuevo solo si se suscribe ahí; sin `pwa_orden` en la metadata se ignoran.

## Configuración en Railway

| Variable | Valor |
| --- | --- |
| POLAR_ENVIRONMENT | production (la misma que ya existe) |
| POLAR_ACCESS_TOKEN | el mismo token de la organización (ya existe) |
| POLAR_PWA_ENABLED | false hasta terminar las pruebas |
| POLAR_PWA_PRODUCT_ID | UUID del producto nuevo de la PWA, pago único |
| POLAR_PWA_PRICE_MINOR | precio en centavos, ej. 2000 |
| POLAR_PWA_CURRENCY | usd |
| POLAR_PWA_WEBHOOK_SECRET | secreto del webhook **nuevo** (no el de optiMAX PC) |
| POLAR_PWA_SUCCESS_URL | opcional, HTTPS; por defecto `https://app.optimax.lat/?pago=ok` |
| POLAR_PWA_ALLOW_CODES | false; true solo durante la prueba privada |
| POLAR_REFUND_WHATSAPP | ya existe; si está, el bot avisa ventas y reembolsos de la PWA (sujeto a la ventana de 24 h de Meta; si falla, queda en el log) |

Además necesita las variables de licencias de la PWA que ya usa el bot (`OPTIMAX_PWA_PRIVATE_KEY`, `OPTIMAX_PWA_PAQUETE_KEY`).

## Pasos en Polar

1. Creá un producto de **pago único** para optiMAX Taller PRO (precio fijo en USD). Copiá su UUID a `POLAR_PWA_PRODUCT_ID` y verificá que `POLAR_PWA_PRICE_MINOR` sea el mismo importe.
2. Settings → Webhooks → **agregá un segundo endpoint**: `https://<dominio-railway>/pwa/polar/webhook`, versión 2026-10, eventos `order.paid` y `order.refunded`. Copiá su secreto a `POLAR_PWA_WEBHOOK_SECRET`. **No toques** el webhook existente de `/polar/webhook`.
3. Con `POLAR_PWA_ENABLED=false` verificá que `GET /pwa/polar/disponible` responda `{"disponible":false}` y que optiMAX PC y SignForge sigan comprando normal.

## Prueba privada

1. En Polar creá un descuento del 100 %, de un solo uso, restringido al producto de la PWA y con vigencia corta.
2. Poné `POLAR_PWA_ENABLED=true` y `POLAR_PWA_ALLOW_CODES=true`. Publicá la PWA con el botón de tarjeta y comprá desde tu celular, escribiendo el código en el checkout. Verificá: orden pagada en Polar, licencia activa en la app, funcionamiento sin conexión.
3. Probá un reembolso desde Polar y comprobá que la app vuelve a DEMO al abrir con internet.
4. Volvé `POLAR_PWA_ALLOW_CODES=false` y deshabilitá el descuento.

## Precios (una sola fuente)

Los precios que ven la app, la página y el aviso al dueño salen de variables de Railway; `GET /pwa/precios` los publica.

| Variable | Valor |
| --- | --- |
| PRECIO_BS | importe en bolivianos, ej. `200`. **Tiene que coincidir con el monto del QR bancario.** Sin la variable: 200 |
| POLAR_PWA_PRICE_MINOR | precio de la tarjeta en centavos; el precio en USDT (Binance, TRON, BEP-20) es el mismo número (2000 → 20 USDT) |
| PRECIO_USDT | solo se usa si no está `POLAR_PWA_PRICE_MINOR`; sin ninguna: 20 |

Al cambiar el precio: 1) QR nuevo en el banco (reemplaza `img/pago/qr-bnb.jpg` en la app); 2) precio del producto en Polar; 3) variables en Railway y redeploy. Si el producto de Polar y `POLAR_PWA_PRICE_MINOR` no coinciden, el bot rechaza los pagos con tarjeta.

## Reversión

`POLAR_PWA_ENABLED=false`: la PWA deja de ofrecer tarjeta y `checkout` se rechaza. El webhook sigue recibiendo para terminar compras ya iniciadas. Las licencias ya activadas siguen funcionando. Para sacar el módulo del todo, quitá de `index.js` el `require` y el bloque `instalarPolarPwa` (marcado con el comentario «optiMAX Taller (PWA)»).

## Límites conocidos

- Si el comprador pierde el dispositivo, la recuperación por email todavía no existe (etapa 2); por ahora hay que escribir por WhatsApp.
- El email de la cuenta viene de lo que escribe el comprador en el checkout de Polar.
- Reembolso parcial: no revoca la licencia.
- Un cliente que paga por tarjeta no figura en el panel de WhatsApp: las ventas se ven en Polar.

## Verificación

`node --test pagos_polar_pwa.test.js` (15 pruebas con Polar simulado: precio y producto, firma, idempotencia, reembolso, reconciliación sin webhook, tope de equipos, aislamiento de eventos de otros productos, rutas HTTP) y `node --test pagos_polar.test.js` (las 16 existentes, sin cambios).

## Archivos

- `pagos_polar_pwa.js`: servicio y rutas.
- `pagos_polar_pwa.test.js`: pruebas.
- `index.js`: monta las rutas antes de `bodyParser.json()` (solo ese cambio).
