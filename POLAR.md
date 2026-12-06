
# Polar para optiMAX PC

El servicio usa el producto de pago único de 49 USD de la organización existente. Railway verifica el checkout y el evento order.paid, genera una clave NCNC1 para el código de PC y guarda la orden y la licencia en la misma transacción. La aplicación consulta la orden mediante un token privado. La URL de regreso de Polar no interviene en la activación.

## Configuración inicial en Railway

1. Hacé un respaldo del volumen de Railway donde está /app/data/inbox.db. Prepará el despliegue de la rama aprobada en el servicio que ya tiene el volumen y OPTIMAX_PRIVATE_KEY. Al iniciar, se crea la tabla polar_ordenes en la misma base. Usá una réplica con acceso al volumen.
2. Configurá las variables siguientes en Railway. Conservá los secretos en Variables del servicio. Dejá las dos banderas en false para el primer arranque.

| Variable | Valor |
| --- | --- |
| POLAR_ENVIRONMENT | production |
| POLAR_ENABLED | false hasta dar de alta el medio de pago |
| POLAR_ACCESS_TOKEN | Token de la organización en producción con checkouts:read, checkouts:write y orders:read |
| POLAR_WEBHOOK_SECRET | Secreto del webhook específico de optiMAX en producción |
| POLAR_OPTIMAX_PC_PRODUCT_ID | UUID del producto optiMAX PC existente, de pago único y 49 USD |
| POLAR_SUCCESS_URL | Opcional, URL HTTPS informativa a la que Polar redirige al comprador |
| POLAR_TEST_ENABLED | false hasta autorizar una prueba privada |
| POLAR_TEST_TOKEN | Token privado de 32 bytes aleatorios, en base64url sin relleno, solo para las pruebas |
| POLAR_TEST_DISCOUNT_ID | UUID del descuento privado para el producto existente |
| POLAR_TEST_DISCOUNT_CENTS | Importe exacto descontado en centavos de USD |
| POLAR_REFUND_WHATSAPP | Opcional, número del administrador en formato internacional sin + para avisar reembolsos |

3. En Polar, abrí Settings → Webhooks. Creá un endpoint HTTPS que apunte al dominio público de Railway seguido por /polar/webhook. Elegí versión 2026-10 y los eventos checkout.created, checkout.expired, order.paid y order.refunded. Copiá el secreto a Railway. Conservá los webhooks que ya existan. [Configuración de webhooks](https://polar.sh/docs/integrate/webhooks/delivery)
4. Verificá que GET /polar/disponible en ese dominio responda con disponible igual a false sin el token privado. En esta etapa el bot debe seguir atendiendo por WhatsApp con su configuración habitual. Si se habilita POLAR_REFUND_WHATSAPP, los avisos están sujetos a la ventana de mensajería de Meta. Si falla la entrega, el reembolso queda registrado en SQLite y en los logs de Railway.
5. Para la versión distribuida, agregá el campo polar_url dentro de datos en el catálogo firmado pagos/pagos.json de optimax-descargas. Su valor es el origen HTTPS verificado del servicio de Railway, sin /polar ni rutas. Volvé a firmar con el mecanismo de publicación existente. El catálogo distribuido contiene solamente el origen público.

## Pruebas privadas en producción

1. Conservá POLAR_ENABLED=false. En Polar, elegí o creá manualmente un descuento privado, restringido a optiMAX PC, con un uso y vigencia corta. Para la primera prueba configurá un descuento del 100 % y POLAR_TEST_DISCOUNT_CENTS=4900. El servicio usa el UUID configurado. El comprador no puede ingresar códigos ni modificar el descuento en el checkout.
2. Generá POLAR_TEST_TOKEN con un generador criptográfico, por ejemplo ejecutando localmente node -p "require('node:crypto').randomBytes(32).toString('base64url')". Guardá el resultado en Railway, fijá POLAR_TEST_ENABLED=true y lanzá una copia DEMO de optiMAX desde una sesión local con OPTIMAX_POLAR_URL y OPTIMAX_POLAR_TEST_TOKEN como variables de proceso. Usá el mismo origen y token de esa prueba. Quitá las variables locales al terminar y evitá pegar tokens en el chat o el historial de comandos.
3. En **Activar PRO**, elegí **Tarjeta**, escribí el nombre de prueba y abrí el checkout. Confirmá visualmente que Polar muestra 0 USD antes de completar. Verificá una orden pagada en Polar, una sola licencia en Railway, activación automática de optiMAX y funcionamiento offline. Para comprobar recuperación, cerrá optiMAX después de abrir el navegador, completá el checkout y volvé a abrir **Activar PRO**.
4. Con autorización expresa del administrador, repetí en otra PC o perfil de Windows con un descuento privado distinto y un importe final positivo acordado. Si se acuerdan 5 USD de base, usá un descuento fijo de 44 USD y POLAR_TEST_DISCOUNT_CENTS=4400. Verificá el total que muestra Polar con los impuestos antes de autorizar el cargo.
5. Poné POLAR_TEST_ENABLED=false y quitá las tres variables de descuento y token de prueba. Deshabilitá los descuentos privados en Polar. Los identificadores y los importes autorizados se conservan por orden para que Railway pueda resolver compras que ya se iniciaron.
6. Después de aprobar ambas pruebas, desplegá el instalador apuntando al origen firmado y poné POLAR_ENABLED=true. Confirmá que Tarjeta aparece y que los medios manuales siguen disponibles.

## Reversión

Poné POLAR_ENABLED=false y POLAR_TEST_ENABLED=false para detener compras nuevas. Conservá el endpoint, sus credenciales y el volumen para recuperar órdenes que ya existen. Podés quitar polar_url del catálogo firmado cuando corresponda. Las claves NCNC1 ya guardadas siguen funcionando offline. Si hay que volver a una versión anterior del backend, mantené un servicio accesible para terminar las activaciones pendientes o liquidalas antes de retirar las rutas Polar. Conservá el respaldo y la tabla de órdenes durante la reversión.

Si se pierde la respuesta de creación del checkout, Railway espera el evento checkout.created, que enlaza la sesión por su metadata. Si el evento tampoco llega, Railway busca la sesión en Polar antes de permitir un nuevo intento. Si Polar está inaccesible, se conserva la compra y se reintenta. Si una sesión se vence, el estado solo pasa a vencida tras consultar a Polar por el checkout y por cualquier orden asociada, incluso si falta el webhook.

## Verificación

- Ejecutá node --test pagos_polar.test.js para las pruebas aisladas. Cubren SQLite y la migración, firma de eventos, credenciales y entradas inválidas, idempotencia, recuperación al reiniciar, descuento privado, impuestos, vencimiento, cancelación, reembolso y modo deshabilitado.
- En optiMAX ejecutá python -m unittest -v test_pagos_polar. Usa claves de prueba efímeras y archivos temporales. La prueba gráfica requiere una sesión de Windows con Tk y acceso a DPAPI.
- Los ensayos con el producto real se registran aparte, con el ID de orden, resultado de la entrega y moneda e importe, sin registrar claves de licencia ni tokens.

## Archivos

- pagos_polar.js contiene las rutas HTTPS, la validación de Polar, la migración y el flujo de órdenes.
- db.js conecta la migración con SQLite y devuelve el ID de la inserción de licencia.
- index.js monta el webhook con el cuerpo original antes del middleware JSON existente.
- pagos_polar.test.js contiene pruebas con Polar simulado y licencias Ed25519 de prueba.
- POLAR.md documenta la configuración, la habilitación y la reversión.

[Crear un checkout](https://polar.sh/docs/api-reference/checkouts/create-session) · [Evento de pago confirmado](https://polar.sh/docs/api-reference/webhooks/order.paid) · [Órdenes por checkout](https://polar.sh/docs/api-reference/orders/list)

## Correo de respaldo de la licencia

Railway puede mandar una copia de la clave al correo que el cliente usó en Polar después de un pago confirmado. El mensaje incluye la clave para esa PC y los pasos para activarla manualmente. Las órdenes previas al despliegue y las compras privadas de prueba quedan fuera del envío automático.

1. En Resend verificá un dominio de envío. Por ejemplo, podés usar envios.optimax.lat y agregar los registros DNS que indique Resend para ese subdominio. Guardá una API key con permiso de envío para ese dominio. [Verificar un dominio en Resend](https://resend.com/docs/dashboard/domains/introduction)
2. En Railway, configurá RESEND_API_KEY, POLAR_EMAIL_FROM (por ejemplo, `optiMAX <licencias@envios.optimax.lat>`) y opcionalmente POLAR_EMAIL_REPLY_TO (por ejemplo, `soporte@optimax.lat`). Poné POLAR_EMAIL_ENABLED=true cuando el remitente esté verificado. Guardá la API key únicamente en Railway.
3. Con el envío habilitado, una nueva venta regular genera el registro en polar_correos dentro de la misma transacción que guarda la licencia. El bot despacha el correo en segundo plano. Si el proveedor no responde, conserva la tarea en SQLite y reintenta con la misma clave de idempotencia durante un máximo de 20 horas. Un correo con estado aceptado fue recibido por la API de Resend. Consultá el panel del proveedor para confirmar entrega o rebote. [Idempotencia de Resend](https://resend.com/docs/dashboard/emails/idempotency-keys)
4. Para pausar el envío, poné POLAR_EMAIL_ENABLED=false. La activación de optiMAX sigue disponible a través del webhook y la consulta de la orden.

## Cupones para clientes en el checkout público

Las sesiones nuevas muestran el campo de cupón en Polar. El precio base de optiMAX PC sigue en 49 USD. En Catalog → Discounts, creá un descuento de importe fijo de 44 USD, asignalo únicamente al producto optiMAX PC, definí un código para el comprador y fijá una fecha de vencimiento y un límite de usos. El precio queda en 5 USD antes de los impuestos que correspondan. Compartí el código con los clientes de la promoción. El código por sí solo no restringe el país de quien lo usa.

Railway compara el descuento de la sesión autenticada de Polar con el de la orden pagada. Las órdenes abiertas antes del despliegue y las compras privadas de prueba conservan la validación original. Los cupones públicos no afectan la entrega del correo de respaldo si está configurado. [Descuentos en Polar](https://polar.sh/features/discounts)

## SignForge Pro en el mismo servicio

Usá el servicio y volumen existentes. Los dos productos comparten el token de Polar, el entorno de producción y el endpoint /polar/webhook, incluido su secreto. En **Variables** de agente-whatsapp agregá:

| Variable nueva | Valor |
| --- | --- |
| POLAR_SIGNFORGE_ENABLED | false durante el despliegue inicial. Cambialo a true para habilitar ventas de SignForge. |
| POLAR_SIGNFORGE_PRODUCT_ID | UUID del producto de pago único SignForge Pro en la misma organización de Polar. |
| POLAR_SIGNFORGE_PRICE_MINOR | Precio base sin cupones ni impuestos, en unidades menores de la moneda. |
| POLAR_SIGNFORGE_CURRENCY | Código de moneda en minúsculas, por ejemplo usd. |
| SIGNFORGE_PRIVATE_KEY | PEM privado del par Ed25519 de SignForge. |
| SIGNFORGE_PUBLIC_KEY | Clave pública base64 del mismo par, idéntica a la incluida en el ejecutable. |

Respaldá el volumen antes de desplegar la rama aprobada. La migración crea una tabla para las claves de SignForge. Las órdenes existentes y las claves de optiMAX siguen usando sus tablas actuales. Los cupones privados de optiMAX siguen asociados a optiMAX.

Configurá el ejecutable de SignForge con el origen HTTPS actual de agente-whatsapp y la clave pública de SignForge. Con POLAR_SIGNFORGE_ENABLED=false, comprobá que GET /polar/disponible conserva la disponibilidad previa de optiMAX y que GET /polar/disponible?producto=signforge_pro responde false. Después de habilitar SignForge, consultá esa misma URL y esperá true. Probá el importe en el checkout de SignForge y la emisión de una clave para la PC indicada con una compra de producción autorizada.

Para pausar SignForge, cambiá solamente POLAR_SIGNFORGE_ENABLED a false. Conservá su configuración de producto, par de firma, webhook y volumen para que las órdenes iniciadas puedan finalizar. Las claves instaladas siguen funcionando offline.
