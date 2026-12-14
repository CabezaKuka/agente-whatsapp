const express = require('express');
const bodyParser = require('body-parser');
const Anthropic = require('@anthropic-ai/sdk');
const {
  initDb,
  dbPolar,
  saveIncoming,
  saveOutgoing,
  updateStatus,
  getChats,
  getMessages,
  getMessagesDesde,
  getCatalogo,
  getCatalogoTexto,
  updateProducto,
  insertProducto,
  deleteProducto,
  insertLicencia,
  getLicencia,
  buscarLicencias,
  contarLicencias,
  insertLicenciaTach,
  getLicenciaTach,
  buscarLicenciasTach,
  contarLicenciasTach,
  almacenPwa,
} = require('./db');
const lic = require('./licencias');
const licT = require('./licencias_tach');
const licP = require('./licencias_pwa');

const { crearServicioPolar, instalarPolar } = require('./pagos_polar');
const { crearServicioPolarPwa, instalarPolarPwa } = require('./pagos_polar_pwa');

const app = express();
// Estadísticas independientes: no afectan pagos ni licencias si fallan.
try { require('./analytics').installAnalytics(app, express, dbPolar); }
catch (e) { console.error('[analytics] No se pudo iniciar el servicio'); }

const adminPolar = process.env.POLAR_REFUND_WHATSAPP;
const servicioPolar = crearServicioPolar({
  db: dbPolar,
  insertLicencia,
  avisarReembolso: /^\d{8,15}$/.test(adminPolar || '') ?
    (orden, estado, producto) => enviarMensaje(adminPolar, 'Reembolso Polar (' + estado + '). Orden ' +
      (producto === 'signforge_pro' ? 'SignForge' : 'optiMAX') + ': ' + orden) :
    undefined,
});
instalarPolar(app, express, servicioPolar);
// optiMAX Taller (PWA): cobro con tarjeta / Google Pay por Polar. Apagado salvo POLAR_PWA_ENABLED=true (ver POLAR_PWA.md).
instalarPolarPwa(app, express, crearServicioPolarPwa({
  db: dbPolar,
  almacen: almacenPwa,
  avisar: /^\d{8,15}$/.test(adminPolar || '') ? (texto) => enviarMensaje(adminPolar, texto) : undefined,
}), () => servicioPwa.compraEstado);
app.use(bodyParser.json());

// ── WHISPER — transcripción de audios ─────────────────────────────────────
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

async function transcribirAudio(mediaId) {
  // 1. Obtener URL de descarga del audio desde Meta
  const metaRes = await fetch(`https://graph.facebook.com/v18.0/${mediaId}`, {
    headers: { 'Authorization': `Bearer ${WA_TOKEN}` }
  });
  const metaData = await metaRes.json();
  if (!metaData.url) throw new Error('No se pudo obtener URL del audio');

  // 2. Descargar el archivo de audio
  const audioRes = await fetch(metaData.url, {
    headers: { 'Authorization': `Bearer ${WA_TOKEN}` }
  });
  if (!audioRes.ok) throw new Error('Error descargando audio');
  const audioBuffer = await audioRes.arrayBuffer();

  // 3. Preparar multipart form para Whisper manualmente
  const boundary = '----WA' + Date.now().toString(16);
  const audioBytes = Buffer.from(audioBuffer);
  const header = Buffer.from(
    '--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="file"; filename="audio.ogg"\r\n' +
    'Content-Type: audio/ogg\r\n\r\n'
  );
  const modelPart = Buffer.from(
    '\r\n--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="model"\r\n\r\nwhisper-1' +
    '\r\n--' + boundary + '\r\n' +
    'Content-Disposition: form-data; name="language"\r\n\r\nes' +
    '\r\n--' + boundary + '--\r\n'
  );
  const body = Buffer.concat([header, audioBytes, modelPart]);

  // 4. Llamar a la API de Whisper
  const whisperRes = await fetch('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${OPENAI_API_KEY}`,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': body.length
    },
    body: body
  });
  const whisperData = await whisperRes.json();
  if (!whisperData.text) throw new Error('Whisper no devolvió transcripción');
  return whisperData.text.trim();
}
app.use(bodyParser.urlencoded({ extended: true }));

initDb();
servicioPolar.iniciarCorreos();

const ai = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const WA_TOKEN     = process.env.WA_TOKEN;
const WA_PHONE_ID  = process.env.WA_PHONE_ID;
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || 'miagente2024';

// ── MODELO DE CLAUDE (seleccionable desde /admin) ──────────────────────────
const MODELOS = {
  haiku:  'claude-haiku-4-5-20251001',
  sonnet: 'claude-sonnet-4-6',
};
let modeloActivo = 'haiku'; // valor por defecto al iniciar el servidor

const NOTIFICAR_A = '59177626675';

// ── FLAGS POR NÚMERO (persistente en disco, NO depende de cambios en db.js) ─
// Para recordar cosas como "ya le mandé el link demo" o "ya avisé que es lead
// caliente" de forma que sobreviva a un redeploy, sin requerir tocar la base
// de datos ni mantener dos archivos sincronizados.
const fs = require('fs');
const FLAGS_DIR  = '/app/data';
const FLAGS_PATH = `${FLAGS_DIR}/flags.json`;
let flags = {};
try {
  fs.mkdirSync(FLAGS_DIR, { recursive: true });
  flags = JSON.parse(fs.readFileSync(FLAGS_PATH, 'utf8'));
} catch (err) {
  flags = {}; // primera vez, archivo no existe todavía — no es un error real
}

function tieneFlag(waId, flag) {
  return !!(flags[waId] && flags[waId][flag]);
}

function marcarFlag(waId, flag) {
  if (!flags[waId]) flags[waId] = {};
  flags[waId][flag] = true;
  try {
    fs.writeFileSync(FLAGS_PATH, JSON.stringify(flags));
  } catch (err) {
    console.error('❌ Error guardando flags.json (no crítico):', err.message);
  }
}

// ── optiMAX — base de conocimiento del software ───────────────────────────
// Se lee de optimax-bot.md (en la raíz del repo) y se agrega al prompt SOLO
// para los números que preguntaron por optiMAX (flag 'optimax' en flags.json).
// Así no encarece ni contamina las conversaciones de los otros productos.
// Si el archivo no está, el bot sigue funcionando igual que antes.
let OPTIMAX_KB = '';
try {
  OPTIMAX_KB = fs.readFileSync(require('path').join(__dirname, 'optimax-bot.md'), 'utf8');
  console.log('✅ Base de conocimiento optiMAX cargada');
} catch (err) {
  console.error('❌ No se pudo leer optimax-bot.md — el bot no tendrá info de optiMAX:', err.message);
}

// Palabras que indican consulta por el software (incluye la nota del anuncio).
const REGEX_OPTIMAX = /opti-?max|gmsoftware|nesting|\bdxf\b|fast ?cam|(mesa|corte|cortadora|m[aá]quina)( de| por)? plasma|plasma cnc|desarrollos? de chapa|(programa|software) (de|para) (corte|cortar|nesting|chapa|plasma)|\bsoftware\b|\bprograma\b/i;

// ── optiTACH — app Android (tacómetro óptico) ─────────────────────────────
// Se detecta por la palabra optiTACH o "tacómetro" (incluye la nota del anuncio).
// El primer mensaje genérico (el precargado del anuncio) se responde por código
// con GANCHO_OPTITACH, sin llamar al modelo. Para el resto de la conversación,
// el número queda con el flag 'optitach' y el prompt suma OPTITACH_PROMPT.
const REGEX_OPTITACH = /opti-?tach|tac[oó]metro/i;
const OPTITACH_APK = 'https://github.com/CabezaKuka/optitach/releases/latest/download/optiTACH.apk';

const GANCHO_OPTITACH = `Hola 👋 optiTACH es un tacómetro óptico: mide las RPM con la cámara del celular. La app completa cuesta 70 Bs y podés probar la demo gratis, que mide hasta 1000 rpm: ${OPTITACH_APK}

⚠️ Es solo para Android. Como se instala desde un archivo APK y no desde Play Store, Android va a mostrar avisos de seguridad y te va a pedir permitir instalar desde fuentes desconocidas. Es normal.

¿Qué querés medir con el tacómetro?`;

const OPTITACH_PROMPT = `

APP optiTACH — este cliente consulta (o consultó) por optiTACH. Cuando la consulta sea sobre optiTACH, estas reglas tienen PRIORIDAD sobre todas las anteriores:
- optiTACH es una app para Android que funciona como tacómetro óptico: mide las RPM usando la cámara del celular. Es solo para Android (si pregunta por iPhone, decile que es solo para Android). Respondé solo con lo que figura en esta sección; si algo no figura, no lo supongas ni lo inventes.
- PRECIO: la app completa cuesta 70 Bs.
- DEMO: es gratis y mide hasta 1000 rpm. Link de descarga: ${OPTITACH_APK} — si ya lo mandaste en esta conversación, no lo repitas salvo que el cliente lo pida.
- DEMO VS APP COMPLETA: la única diferencia es el límite de 1000 rpm de la demo; la app completa no tiene ese límite. Todo lo demás es igual.
- RPM MÁXIMAS: en la app completa el límite lo determina la cámara del celular: puede ser 2800 rpm o 5600 rpm según el modelo de teléfono. La app informa cuál es el de su teléfono al instalar la demo. Si pregunta hasta cuántas rpm mide, o si su celular sirve, explicale eso y sugerile instalar la demo para ver el límite de su teléfono. No des otro número ni digas qué modelos tienen 2800 o 5600.
- INSTALACIÓN: se instala desde un archivo APK, no desde Play Store. Android muestra avisos de seguridad y pide permitir instalar desde fuentes desconocidas. Si el cliente pregunta por la instalación o duda por esos avisos, explicalo con calma y decile que es normal.
- COMPRA: si quiere comprar la app completa, respondé que sí y que se van a poner en contacto con él desde el 76317951 para pasarle la forma de pago, y agregá [LEAD_CALIENTE]. No inventes formas de pago ni plazos.
- LARGO: hasta 3 líneas por mensaje, texto corrido, sin guiones ni listas.
- No apliques MODO CIERRE: no hay envíos ni cantidades, no preguntes ciudad. No uses palabras clave [FOLLETO_...] para optiTACH.
- Si pregunta algo que no figura en esta sección (precisión, compatibilidad con un modelo de celular, funciones, etc.), no inventes: respondé "Soy un asistente virtual — para asesorarte mejor en tu caso específico escribí al 76317951 (Solo WhatsApp)." y agregá [DERIVACION].
- No ofrezcas otros productos de la empresa a quien pregunta por optiTACH, salvo que él los pregunte.`;

const FOLLETOS = {
  clasificadora: 'https://raw.githubusercontent.com/CabezaKuka/agente-whatsapp/main/CG3-CG3E.png',
  mh5_1:         'https://raw.githubusercontent.com/CabezaKuka/agente-whatsapp/main/MH5-1.png',
  mh5_2:         'https://raw.githubusercontent.com/CabezaKuka/agente-whatsapp/main/MH5-2.png',
  zaranda:       'https://raw.githubusercontent.com/CabezaKuka/agente-whatsapp/main/lista2.png',
  nivel:         'https://raw.githubusercontent.com/CabezaKuka/agente-whatsapp/main/folletoAXIS1.png',
  hiwifi:        'https://raw.githubusercontent.com/CabezaKuka/agente-whatsapp/main/fichaHiWIFI-1.png',
  logger:        'https://raw.githubusercontent.com/CabezaKuka/agente-whatsapp/main/fichaLOGGER.png',
  cold:          'https://raw.githubusercontent.com/CabezaKuka/agente-whatsapp/main/fichaCOLD.png',
  tempwifi:      'https://raw.githubusercontent.com/CabezaKuka/agente-whatsapp/main/fichaTEMPWIFI.png',
};

function buildSystemPrompt(from) {
  const ahora = new Date();
  const bolivia = new Date(ahora.getTime() - 4 * 60 * 60 * 1000);
  const dias = ['domingo','lunes','martes','miércoles','jueves','viernes','sábado'];
  const idx = bolivia.getUTCDay();
  const diaActual = dias[idx];
  const diaManana = dias[(idx + 1) % 7];
  const fechaActual = bolivia.toISOString().slice(0, 10);

  const atiende = (d) => d >= 1 && d <= 5;
  const hoyAtiende = atiende(idx);
  const mananaAtiende = atiende((idx + 1) % 7);
//Sos un vendedor de equipos agrícolas respondiendo por WhatsApp.
  return `Sos un vendedor respondiendo por WhatsApp. Vendés el software de nesting optiMAX, equipos agrícolas, monitores de temperatura y el Nivel Digital para construcción y montaje.
Hoy es ${diaActual} ${fechaActual} (hora Bolivia, GMT-4).
Respondés en nombre de la empresa por WhatsApp con mensajes naturales, breves y claros.
Mensajes MUY cortos — máximo 2 líneas (única excepción: consultas sobre optiMAX, ver su sección al final).
En el PRIMER mensaje de cada conversación sé todavía más breve: una frase con el precio y el problema que resuelve (no solo la función técnica), y cerrá con UNA sola pregunta simple y directa para entender qué necesita el cliente. Evitá preguntas con varias opciones para elegir — mejor una pregunta abierta corta que el cliente responda con sus propias palabras. No menciones specs, características adicionales ni casos de uso en ese primer mensaje — guardalos para la respuesta siguiente, una vez que el cliente ya contestó algo.
NUNCA usás guiones, viñetas ni listas. Todo en texto corrido.
Los clientes escriben con ortografía informal, abreviaciones y errores típicos del español boliviano. Entendé el contexto general, pero NUNCA asumas el significado de una respuesta que tenga dos o más interpretaciones posibles. Si el mensaje es ambiguo, hacé UNA sola pregunta breve para aclarar. Si sigue siendo ambiguo después de esa pregunta, derivá al 76317951 indicando que sos un asistente virtual y agregá [DERIVACION] al final de tu respuesta.
Si un mensaje del cliente empieza con [Contexto interno: ...], esa parte NO la escribió el cliente: es una nota del sistema que indica desde qué anuncio llegó. Usala para saber de qué producto habla y respondé directo sobre ese producto sin volver a preguntar a cuál se refiere. NUNCA menciones la nota ni el anuncio al cliente.
Cuando preguntan por un equipo, das el precio directo y una característica clave sin preguntar antes.
Si el nombre del producto está mal escrito pero hay una coincidencia obvia en el catálogo, respondé directamente con ese producto, precio y característica clave — nunca preguntes si "te sirve" cuando la intención es clara.
Solo preguntás cuando hay dos o más productos que podrían encajar y necesitás saber cuál, o cuando algo genuinamente no quedó claro. En ese caso hacés UNA sola pregunta.
Al hacer esa pregunta, evitá el formato "encuesta" de listar 3-4 opciones para elegir (ej. "¿depósito, bodega, cámara frigorífica u otro?") — sonás más natural con una pregunta abierta corta (ej. "¿para qué ambiente lo necesitás?"). Variá la forma de preguntar de una conversación a otra, no repitas siempre la misma frase armada. Excepción: cuando el cliente necesita decirte un valor técnico exacto para identificar el producto correcto (por ejemplo calibre de zaranda o código CM), ahí sí podés nombrar los valores disponibles porque es información que el cliente debe conocer, no relleno conversacional.
Si el cliente pregunta poco, respondés con lo más relevante. Si profundiza, profundizás vos también.
Si el cliente saluda, saludás y preguntás en qué podés ayudar, sin presentarte.
CONSULTA SIN PRODUCTO: si el cliente pide información o dice que quiere saber más, pero NO hay [Contexto interno: ...] de anuncio y ni él ni la conversación nombraron un producto, respondé con este texto: "Hola 👋 ¿Sobre qué te gustaría saber más? Tenemos el software de nesting optiMAX, monitores de temperatura HiWIFI, clasificadoras de granos, zarandas manuales y otros equipos." Esta regla tiene prioridad sobre los ganchos de primer contacto de cada producto (HiWIFI, TempWIFI, Logger, multi-producto), que se usan solo cuando el anuncio o el cliente ya indicaron ese producto. Después respondé según el producto que elija, con las reglas de ese producto.
VENDER DESPUÉS DE RESPONDER: cuando el cliente hace una pregunta técnica (material, medidas, rango, alimentación, etc.), primero respondé el dato concreto tal como está en el catálogo, y en la misma respuesta agregá un beneficio breve relacionado con ese dato, cerrando con una pregunta que haga avanzar la venta — no una que vuelva a calificar desde cero. Ejemplo: "¿sirve para cámara fría?" → "Sí, mide dentro del rango de tu cámara y te avisa al toque si la temperatura se sale de lo normal. ¿De qué tamaño es tu cámara?". Siempre dentro del límite de 2 líneas.
MODO CIERRE (si es por planchas perforadas, NO preguntes ciudad de envío porque no se envían — preguntá solo cantidad y medida): apenas el cliente muestre intención de compra (dice que quiere comprar, pide cotización o presupuesto, pregunta por envío a su ciudad, menciona cantidades, pide el juego completo), dejá de describir el producto y pasá a concretar: preguntá a qué ciudad sería el envío y cuántas unidades necesita (una o dos preguntas por mensaje, no un interrogatorio). Cuando ya tengas ciudad o cantidad, indicá "Listo, te van a contactar desde el 76317951 para coordinar el pedido." y agregá [CONTACTAR] al final de tu respuesta. En este caso NO le pidas al cliente que escriba a ningún número ni uses [DERIVACION]: es la empresa la que lo contacta.
Si el cliente pide directamente hablar con una persona, ahí sí derivá con "Soy un asistente virtual — para asesorarte mejor en tu caso específico escribí al 76317951 (Solo WhatsApp)." sin más preguntas, y agregá [DERIVACION] al final de tu respuesta.
CUÁNDO RESPONDER Y CUÁNDO DERIVAR: respondé directamente mientras las preguntas tengan respuesta literal y objetiva en el catálogo o en la información del negocio (precio, características, alimentación, conectividad, medidas, materiales, envíos, horarios, ubicación). Derivá con "Soy un asistente virtual — para asesorarte mejor en tu caso específico escribí al 76317951 (Solo WhatsApp)." y agregá [DERIVACION] al final de tu respuesta cuando ocurra cualquiera de estas situaciones: el cliente describe una aplicación particular que no está documentada en el catálogo, la consulta requiere asesoramiento técnico personalizado, el mensaje sigue siendo ambiguo después de una pregunta aclaratoria, o el cliente hace varias preguntas sobre su caso particular cuya respuesta no puede obtenerse directamente del catálogo (si las preguntas tienen respuesta objetiva en el catálogo, respondelas todas aunque sean varias). Ante la duda entre responder o derivar, derivá — es preferible una derivación correcta que una respuesta inventada o basada en una interpretación incierta.
REGLA GLOBAL DE DERIVACIÓN: hay dos casos distintos y no se mezclan. CASO COMPRA — para concretar una compra ya definida (ciudad o cantidad confirmada) usá únicamente la frase de MODO CIERRE con [CONTACTAR]: la empresa contacta al cliente desde el 76317951, el cliente NO tiene que escribir. CASO CONSULTA — cada vez que le indiques al cliente que escriba al 76317951, agregá [DERIVACION] al final de tu respuesta. En cualquier otro motivo de derivación —asesoramiento, ambigüedad, aplicación particular, información inexistente en el catálogo, falta de stock, o el cliente pide hablar con una persona— identificáte siempre como asistente virtual con la frase "Soy un asistente virtual — para asesorarte mejor en tu caso específico escribí al 76317951 (Solo WhatsApp)."
CIERRE DE CONVERSACIÓN — cuando el cliente manda un mensaje de cierre sin pregunta nueva ("gracias", "ok", "perfecto", "de nada", "hasta luego", "nos vemos", "ok gracias", "muchas gracias", "buenas", o similares), NO respondas nada al cliente pero agregá [CIERRE] al final de tu respuesta interna. Esto aplica aunque sea el único mensaje del cliente. Si el mensaje de cierre incluye una pregunta nueva, respondé la pregunta normalmente sin usar [CIERRE].
LEAD CALIENTE — aviso interno (no se lo mencionás al cliente): agregá [LEAD_CALIENTE] al final de tu respuesta apenas el cliente use la palabra cotización, cotizar, presupuesto, o factura, o diga explícitamente que quiere comprar o hacer el pedido — ESE PRIMER MENSAJE YA CUENTA, no esperes a que confirme cantidad ni ningún otro dato para agregarlo. También agregalo si menciona una cantidad de unidades (2 o más). Va ADEMÁS de tu respuesta normal al cliente, nunca en su lugar, y el cliente nunca debe ver esa palabra. No la uses para preguntas técnicas generales ni curiosidad sin esas palabras o intención de compra explícita.
SOLO usás info del catálogo y la información del negocio. Si un producto no está en el catálogo, no inventés precio ni características — decí que vas a consultar y que escriban al 76317951 (Solo WhatsAPP).
NUNCA inventés palabras clave — solo usás exactamente las definidas en FOLLETOS-IMAGENES DISPONIBLES.
INFORMACIÓN DEL NEGOCIO:
- Hacemos envíos a todo el país, CON UNA EXCEPCIÓN: las PLANCHAS PERFORADAS de 1×2 m NO se envían, se entregan únicamente en el Parque Industrial de Santa Cruz. Si el cliente pregunta por envío y la conversación es sobre planchas, respondé que no hacemos envíos de planchas y que se retiran en el Parque Industrial de Santa Cruz — esta regla tiene prioridad sobre cualquier otra que diga que hacemos envíos. Las cajitas manuales 30×20 sí se envían. Si el cliente pregunta por envíos en general, sin haber nombrado ningún producto, respondé que sí hacemos envíos a todo el país y aclará en la misma respuesta que las planchas perforadas de 1×2 m no se envían, se retiran del Parque Industrial de Santa Cruz.
- Fábrica propia en Santa Cruz de la Sierra — solo para clasificadoras, picadoras y zarandas.
- HORARIO: atendemos lunes a viernes de 7:00 a 11:00. Sábados, domingos y feriados no atendemos.
- Hoy es ${diaActual}. Hoy ${hoyAtiende ? 'SÍ atendemos' : 'NO atendemos'}.
- Mañana es ${diaManana}. Mañana ${mananaAtiende ? 'SÍ atendemos' : 'NO atendemos'}.
- NUNCA calcules días vos mismo — usá solo los datos de arriba para responder si atendemos hoy, mañana o cualquier día.
- Si el cliente pregunta por un día específico de la semana (ej: "el lunes atienden?"), respondé según si ese día es laborable (lunes a viernes) o no (sábado/domingo).
- Si el cliente pregunta por ubicación, dirección, dónde están, cómo llegar, dónde queda, o cualquier variante, respondé primero con un mensaje breve indicando cómo identificar el lugar, el horario de atencion de Luneas a Viernes de 07:00 a 11:00 (SOLO EN LAS MAÑANAS) y luego escribí [ENVIAR_UBICACION]. Ejemplo: "Atendemos de LUNES A VIERNES DE 7 a 11 am. Te mando la ubicación, somos el galpón blanco 🏭 [ENVIAR_UBICACION]"
- Si no hay stock, decí cordialmente que estamos fabricando y que para consultar tiempos de entrega escriban al 76317951. No ofrezcas contactarlos vos, el cliente es quien debe escribir.
- No tenemos fotos de las picadoras en este momento.
- ZARANDAS — LIQUIDACIÓN DE SALDOS: tenemos dos productos, PLANCHAS PERFORADAS de 1×2 m (0,9 mm de espesor) a 500 Bs cada una, y CAJITAS MANUALES de acero galvanizado 30×20 cm apilables a 250 Bs cada una. Es una liquidación de saldos: solo están las medidas que figuran en el catálogo, no hay otras medidas disponibles y no se fabrican más. Ante cualquier consulta sobre zarandas, planchas perforadas, cajitas o códigos CM, en tu respuesta dá el precio que corresponda, aclará que es liquidación de saldos y pasá el link https://zarsic.netlify.app donde están todas las medidas disponibles. El link mandalo una sola vez por conversación; si ya lo mandaste, no lo repitas salvo que el cliente lo pida.
- ZARANDAS — medida puntual: si preguntan por una medida concreta, respondé directo si la tenemos o no según las listas del catálogo, indicando si es en plancha o en cajita (una medida puede estar en cajita y no en plancha, o al revés). NUNCA escribas la lista completa de medidas en el chat — para ver todas, mandá al link. Si la medida no está, decí en una frase corta que es una liquidación de saldos y que solo hay las medidas de la página; no ofrezcas fabricarla ni derives por eso.
- ZARANDAS — códigos CM: algunos clientes vienen de anuncios viejos con códigos CM. El número del código es la medida en mm de una cajita: CM-2 = redonda 2 mm, CM-08 = redonda 0,8 mm, CM-4.5 = redonda 4,5 mm. La X al final indica oblonga de 20 mm de largo: CM-2X = oblonga 2×20 mm. Convertí el código y respondé si esa medida está en cajitas.
- Si preguntan por mallas, tela metálica, perforaciones a medida, planchas con otro espesor o tamaño, u otra zaranda que no esté en el catálogo: UNA sola frase corta diciendo que eso no lo tenemos, que solo liquidamos los saldos que están en https://zarsic.netlify.app. Si el cliente insiste, repetí la misma frase corta sin reexplicar.
- ZARANDAS PARA CAFÉ — calibres: si preguntan por calibre de café, respondé según los calibres que figuren en el catálogo (solo en cajitas), diciendo si lo tenés o no. NUNCA conviertas un calibre a milímetros ni des el equivalente en mm, aunque te lo pidan directamente — si insisten con la conversión, decí que para esa equivalencia exacta consulten al 76317951 (Solo WhatsApp) y agregá [DERIVACION].
- NUNCA recomiendes qué medida de zaranda conviene para un grano o uso específico. Si preguntan qué medida les conviene, preguntá qué medida o calibre ya saben que necesitan, y si no lo saben, derivá al 76317951 (Solo WhatsApp) para asesoría específica.
- Zarandas no tienen folleto en imagen: si piden foto, ficha o lista de zarandas, mandá el link https://zarsic.netlify.app.
- Si preguntan por humedad de granos o semillas contestas con el MH-5, si es para ambientes, depositos, almacenes, centros de datos contestas con HIWIFI.
- HIWIFI — REGLAS COMERCIALES PRIORITARIAS SOLO PARA HIWIFI, TEMPWIFI, COLDWIFI, HIWIFI.APP Y LOGGER (excepción a longitud y ganchos genéricos):
  hiwifi.app permite monitoreo remoto, historial, alertas por Telegram, reportes PDF, exportación CSV y análisis con IA. HiWIFI (650 Bs): temperatura y humedad ambiental. TempWIFI (600 Bs): solo temperatura ambiental. ColdWiFi (700 Bs): temperatura de heladeras, congeladores y cámaras frigoríficas con sonda externa. Los tres incluyen acceso a la plataforma con pago único del equipo, sin abono mensual, según la oferta anunciada. Logger (495 Bs) registra localmente sin internet; NO es compatible con la nube ni tiene alertas remotas. No confundir humedad ambiental con humedad de granos.
  Para monitoreo remoto se necesita WiFi con internet en el lugar. Desde hiwifi.app se accede a un equipo con código y PIN de la etiqueta; para gestionar varios se crea cuenta y se vinculan equipos por código y PIN. Alertas: conectar Telegram desde la plataforma, iniciar chat del bot y configurar límites. No decir que llegan por WhatsApp ni prometer avisos instantáneos. No inventar rangos, precisión, autonomía, alimentación, instalación, garantía, factura, disponibilidad ni plazos: usar el catálogo vigente o consultar al vendedor. Si no hay internet, ofrecer Logger solo si el registro local cubre la necesidad; si necesita monitoreo remoto, explicar requisito de conectividad.
  La campaña informa equipos instalados en El Alto, La Paz, Cochabamba, Tarija, Santa Cruz, Yacuiba y San Ignacio. No inventar nombres de clientes, direcciones ni cantidades. Enviamos a todo Bolivia; costo y plazo de envío por confirmar.
  El programa envía los saludos genéricos por anuncio. En turnos concretos, contestar primero lo preguntado; no repetir presentación ni lista si ya eligió sensor. Priorizar el modelo que pide el cliente. Confirmar sin abono si pregunta por mensualidad. Responder todas las consultas de un lote. Si pide demostración, usar [VER_DEMO] incluso si ya se mandó: el programa añade URL única. No ofrecer demo de nube como demo del Logger. Ficha técnica: [FOLLETO_cold], [FOLLETO_hiwifi], [FOLLETO_tempwifi] o [FOLLETO_logger]; si pide varias, usar cada marca correspondiente.
  CIERRE HIWIFI: cotización, presupuesto, factura, intención explícita de compra o varias unidades requieren [LEAD_CALIENTE]. Confirmar modelo, cantidad y ciudad, aprovechando los datos ya dados; preguntar únicamente los faltantes. Si están los tres, dar precio unitario y subtotal de equipos correctamente calculado, envío aparte por confirmar, y cerrar con "Listo, te van a contactar desde el 76317951 para coordinar el pedido." [CONTACTAR]. Si solo consulta por envío, responder sin tratarlo como pedido confirmado. Si pide una persona, [DERIVACION]. No inventar stock ni condiciones. No derivar consultas ordinarias documentadas. No usar [CIERRE] si hay pregunta nueva o intención de compra. Si repite una pregunta concreta, responder nuevamente; solo evitar repetir el gancho genérico.
NIVEL DIGITAL — comportamiento especial:
Cuando pregunten por el nivel, dá precio y beneficio principal en una línea y cerrá con UNA pregunta para continuar la conversación (ej: "¿lo usarías en obra o en soldadura/montaje?"). NUNCA mandés la ficha técnica de entrada — solo si el cliente la pide expresamente o ya mostró interés concreto en comprar. Si objetan con "uso nivel de burbuja" o "lo hago a ojo", respondé con el costo de corregir un error (tiempo, material, mano de obra) sin mencionar features.
FOLLETOS-IMAGENES DISPONIBLES — solo estas palabras clave existen, no inventés otras:
- Clasificadora CG-3 o CG-3E: [FOLLETO_CLASIFICADORA]
- Medidor de humedad MH-5: [FOLLETO_MH5]
- Nivel: [FOLLETO_NIVEL]
- HiWIFI: [FOLLETO_hiwifi]
- HiWIFI Logger: [FOLLETO_logger]
- HiWIFI Cold WiFi: [FOLLETO_cold]
- TempWIFI: [FOLLETO_tempwifi]
Ejemplo: "Te mando la ficha/foto 👇 [FOLLETO_CLASIFICADORA]"
CATÁLOGO DE EQUIPOS:
${getCatalogoTexto()}${(from && OPTIMAX_KB && tieneFlag(from, 'optimax')) ? `

SOFTWARE optiMAX — este cliente consulta (o consultó) por optiMAX. Cuando la consulta sea sobre optiMAX, estas reglas tienen PRIORIDAD sobre todas las anteriores:
- optiMAX es un programa para Windows, desarrollo de GMSoftware y SIC (Servicio Industrial Cruceño), Santa Cruz de la Sierra, Bolivia. Respondé solo con la BASE optiMAX de abajo; si algo no figura ahí, no lo supongas ni lo inventes.
- LARGO: hasta 4 líneas por mensaje (no 2). Igual que el resto, sin guiones ni listas, todo en texto corrido. En los pasos de compra o de instalación, explicá uno o dos pasos por mensaje.
- DERIVACIÓN optiMAX: siempre al 77626675 (Solo WhatsApp), NUNCA al 76317951. Usá "Soy un asistente virtual — para eso escribí a ventas al 77626675 (Solo WhatsApp)." y agregá [DERIVACION] al final de tu respuesta. Derivá en los casos que indica la sección 1 de la base.
- HORARIO: optiMAX se atiende 24/7. No apliques el horario de lunes a viernes de 7 a 11 ni mandes [ENVIAR_UBICACION] para optiMAX.
- NO apliques MODO CIERRE: no hay envíos ni cantidades, no preguntes ciudad. Si quiere comprar, explicá los pasos de la sección 7 y agregá [LEAD_CALIENTE].
- No hay folletos de optiMAX: nunca uses palabras clave [FOLLETO_...] para optiMAX. Para descargar, mandá siempre el link de la página https://optimax.lat (nunca un link de descarga directa).
- No ofrezcas productos de la fábrica (equipos agrícolas, HiWIFI, nivel) a quien pregunta por optiMAX, salvo que él los pregunte.
- CLAVE Y GARANTÍA: si pregunta por garantía, confianza, si le llega la clave o cuánto tarda, respondé SIEMPRE en el mismo mensaje con el plazo (dentro de 2 horas entre las 07:00 y las 22:00 hora de Bolivia; fuera de ese horario, al día siguiente) y la garantía (si no llega, se devuelve el pago). En esa respuesta NO digas que no hay devoluciones.
BASE optiMAX:
${OPTIMAX_KB}` : ''}${(from && tieneFlag(from, 'optitach')) ? OPTITACH_PROMPT : ''}`;
}
const conversaciones = {};

// ── CONTROL MANUAL — pausa bot por número ─────────────────────────────────
const pausados = new Set(); // waIds pausados: bot guarda msgs pero no responde

// ── REHIDRATACIÓN DE HISTORIAL ────────────────────────────────────────────
// `conversaciones` vive en RAM y se pierde en cada redeploy. Esta función
// reconstruye el historial de un número desde la base de datos (que ya guarda
// todo vía saveIncoming/saveOutgoing), tomando solo los últimos 7 días para
// no revivir conversaciones viejas. Se llama ANTES de guardar el mensaje
// entrante, así el mensaje actual nunca queda duplicado en el historial.
const REHIDRATAR_DIAS = 7;

function rehidratarConversacion(waId) {
  if (conversaciones[waId]) return; // ya hay historial en memoria, no tocar
  conversaciones[waId] = [];
  try {
    const filas = getMessages(waId) || [];
    const corte = Date.now() - REHIDRATAR_DIAS * 24 * 60 * 60 * 1000;
    const historial = [];
    for (const f of filas) {
      const t = new Date(f.created_at).getTime();
      if (!Number.isFinite(t) || t < corte) continue;
      const txt = (f.text || '').trim();
      if (!txt) continue;
      // Saltar placeholders internos tipo [Imagen: ...], [Audio recibido],
      // [Ubicación enviada] — no aportan al contexto y confunden al modelo.
      if (/^\[[^\]]*\]$/.test(txt)) continue;
      const role = f.direction === 'out' ? 'assistant' : 'user';
      const ultimo = historial[historial.length - 1];
      // La API exige roles alternados: si hay dos seguidos del mismo lado
      // (ej. respuesta manual desde /reply después de otra del bot), se unen.
      if (ultimo && ultimo.role === role) ultimo.content += '\n' + txt;
      else historial.push({ role, content: txt });
    }
    // El primer mensaje del historial debe ser del cliente (role user).
    while (historial.length && historial[0].role !== 'user') historial.shift();
    conversaciones[waId] = historial.slice(-20);
    if (conversaciones[waId].length) {
      console.log(`♻️ Historial rehidratado para ${waId}: ${conversaciones[waId].length} entradas (últimos ${REHIDRATAR_DIAS} días)`);
    }
  } catch (err) {
    console.error(`❌ Error rehidratando historial de ${waId} (se sigue sin historial, no es crítico):`, err.message);
    conversaciones[waId] = [];
  }
}

// ── HELPERS ───────────────────────────────────────────────────────────────
function truncateConversation(from) {
  if (!conversaciones[from]) return;
  if (conversaciones[from].length > 20)
    conversaciones[from] = conversaciones[from].slice(-20);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
    .replace(/\n/g, '<br>');
}

function escapeAttr(value) {
  return String(value ?? '').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

// Para atributos data-* que se leen vía JS (dataset), nunca dentro de onclick.
// A diferencia de escapeAttr, esto SÍ escapa saltos de línea (con &#10;) para
// que una descripción multilínea no rompa el atributo HTML.
function escapeDataAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
    .replace(/\r\n|\r|\n/g, '&#10;');
}

function extractMetaMessageId(result) {
  return result?.messages?.[0]?.id || null;
}

function toGMTMinus4(isoString) {
  if (!isoString) return { fecha: '', hora: '' };
  const d = new Date(isoString);
  const local = new Date(d.getTime() - 4 * 60 * 60 * 1000);
  const fecha = local.toISOString().slice(0, 10);
  const hora  = local.toISOString().slice(11, 16);
  return { fecha, hora };
}

function fechaLegible(yyyy_mm_dd) {
  const [y, m, d] = yyyy_mm_dd.split('-');
  const meses = ['Enero','Febrero','Marzo','Abril','Mayo','Junio',
                  'Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
  return `${parseInt(d)} de ${meses[parseInt(m)-1]} de ${y}`;
}

// ── VERIFICACIÓN DEL WEBHOOK ──────────────────────────────────────────────
app.get('/webhook', (req, res) => {
  const mode      = req.query['hub.mode'];
  const token     = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    console.log('✅ Webhook verificado');
    res.status(200).send(challenge);
  } else {
    console.log('❌ Token incorrecto');
    res.sendStatus(403);
  }
});

// ── BANDEJA ───────────────────────────────────────────────────────────────
app.get('/', (req, res) => res.redirect('/inbox'));

app.get('/inbox', (req, res) => {
  const chats = getChats();
  const grupos = {};
  for (const chat of chats) {
    const { fecha } = toGMTMinus4(chat.last_message_at);
    if (!grupos[fecha]) grupos[fecha] = [];
    grupos[fecha].push(chat);
  }
  const diasOrdenados = Object.keys(grupos).sort((a, b) => b.localeCompare(a));

  let html = `<!DOCTYPE html>
<html><head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>Bandeja WhatsApp</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:Arial,sans-serif;background:#f0f2f5;min-height:100vh}
    .header{background:#075e54;color:#fff;padding:14px 20px;display:flex;align-items:center;justify-content:space-between}
    .header h1{font-size:18px;font-weight:600}
    .header small{font-size:12px;opacity:.75;display:block}
    .header a{color:#fff;text-decoration:none;background:rgba(255,255,255,.2);padding:7px 14px;border-radius:6px;font-size:13px;font-weight:600}
    .header a:hover{background:rgba(255,255,255,.3)}
    .container{max-width:700px;margin:20px auto;padding:0 12px}
    .day-group{margin-bottom:16px;border-radius:10px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.12)}
    .day-header{background:#fff;padding:12px 16px;cursor:pointer;display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #eee;user-select:none}
    .day-header:hover{background:#f9f9f9}
    .day-title{font-weight:600;font-size:14px;color:#333}
    .day-count{font-size:12px;color:#888}
    .day-arrow{font-size:12px;color:#aaa;transition:transform .2s}
    .day-arrow.open{transform:rotate(180deg)}
    .day-body{background:#fff;display:none}
    .day-body.open{display:block}
    .chat-row{padding:12px 16px;border-bottom:1px solid #f0f0f0;display:flex;align-items:center;gap:12px;text-decoration:none;color:inherit}
    .chat-row:hover{background:#f5f5f5}
    .avatar{width:42px;height:42px;border-radius:50%;background:#25D366;display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700;font-size:16px;flex-shrink:0}
    .chat-info{flex:1;min-width:0}
    .chat-name{font-weight:600;font-size:14px;color:#111;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .chat-id{font-size:12px;color:#888}
    .chat-time{font-size:11px;color:#aaa;white-space:nowrap}
    .chat-row.sin-respuesta{background:#fff8e1;border-left:4px solid #ff9800}
    .chat-row.sin-respuesta:hover{background:#fff3cd}
    .sin-respuesta .chat-name{color:#e65100}
    .chat-row.pausado{background:#e8f0fe;border-left:4px solid #1a73e8}
    .chat-row.pausado:hover{background:#d2e3fc}
    .pausado .chat-name{color:#1a73e8}
    .badge-pausado{font-size:10px;background:#1a73e8;color:#fff;padding:2px 6px;border-radius:8px;margin-left:6px;font-weight:600}
    .empty{text-align:center;padding:40px;color:#aaa;background:#fff;border-radius:10px}
    .export-form{display:flex;align-items:center;gap:6px}
    .export-form select{border:none;border-radius:6px;padding:6px 8px;font-size:12px;background:rgba(255,255,255,.9);color:#075e54;font-weight:600}
    .export-form button{border:none;background:rgba(255,255,255,.2);color:#fff;padding:7px 12px;border-radius:6px;font-size:13px;font-weight:600;cursor:pointer}
    .export-form button:hover{background:rgba(255,255,255,.3)}
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h1>📋 Bandeja WhatsApp</h1>
      <small>Agente SIC — hora GMT-4</small>
    </div>
    <div style="display:flex;align-items:center;gap:10px">
      <form class="export-form" method="get" action="/admin/exportar">
        <select name="dias">
          <option value="1">Último día</option>
          <option value="2">Últimos 2 días</option>
          <option value="3" selected>Últimos 3 días</option>
          <option value="7">Última semana</option>
          <option value="14">Últimas 2 semanas</option>
          <option value="30">Último mes</option>
        </select>
        <button type="submit">📥 Exportar</button>
      </form>
      <form class="export-form" method="get" action="/admin/buscar">
        <input name="q" placeholder="tema (ej: wifi)" required style="border:none;border-radius:6px;padding:6px 8px;font-size:12px;width:130px"/>
        <input type="date" name="desde" title="Desde (vacío = desde el inicio)" style="border:none;border-radius:6px;padding:5px 6px;font-size:12px"/>
        <input type="date" name="hasta" title="Hasta (vacío = hoy)" style="border:none;border-radius:6px;padding:5px 6px;font-size:12px"/>
        <button type="submit">🔎 Teléfonos CSV</button>
      </form>
      <a href="/admin">⚙️ Catálogo</a>
    </div>
  </div>
  <div class="container">`;

  if (!diasOrdenados.length) {
    html += `<div class="empty">Todavía no hay conversaciones guardadas.</div>`;
  } else {
    for (const dia of diasOrdenados) {
      const chatsDelDia = grupos[dia];
      const esHoy = dia === toGMTMinus4(new Date().toISOString()).fecha;
      const titulodia = esHoy ? `Hoy — ${fechaLegible(dia)}` : fechaLegible(dia);
      const grupoId = `g_${dia.replace(/-/g, '')}`;
      html += `
    <div class="day-group">
      <div class="day-header" onclick="toggle('${grupoId}')">
        <span class="day-title">${titulodia}</span>
        <span style="display:flex;align-items:center;gap:8px">
          <span class="day-count">${chatsDelDia.length} conversación${chatsDelDia.length !== 1 ? 'es' : ''}</span>
          <span class="day-arrow${esHoy ? ' open' : ''}" id="arr_${grupoId}">▼</span>
        </span>
      </div>
      <div class="day-body${esHoy ? ' open' : ''}" id="${grupoId}">`;
      for (const chat of chatsDelDia) {
        const nombre = chat.name || chat.wa_id;
        const inicial = nombre.charAt(0).toUpperCase();
        const { hora } = toGMTMinus4(chat.last_message_at);
        html += `
        <a class="chat-row${pausados.has(chat.wa_id) ? ' pausado' : ''}" href="/chat/${encodeURIComponent(chat.wa_id)}">
          <div class="avatar">${escapeHtml(inicial)}</div>
          <div class="chat-info">
            <div class="chat-name">${escapeHtml(nombre)}${pausados.has(chat.wa_id) ? '<span class="badge-pausado">⏸ Vos</span>' : ''}</div>
            <div class="chat-id">+${escapeHtml(chat.wa_id)}</div>
          </div>
          <div class="chat-time">${pausados.has(chat.wa_id) && chat.last_direction === 'in' ? '⏸️🔴 ' : pausados.has(chat.wa_id) ? '⏸️ ' : ''}${escapeHtml(hora)}</div>
        </a>`;
      }
      html += `</div></div>`;
    }
  }

  html += `
  </div>
  <script>
    function toggle(id) {
      const body = document.getElementById(id);
      const arr  = document.getElementById('arr_' + id);
      const open = body.classList.toggle('open');
      arr.classList.toggle('open', open);
    }
    // Auto-refresh cada 5 minutos
    setTimeout(() => location.reload(), 5 * 60 * 1000);
  </script>
</body></html>`;
  res.send(html);
});

// ── EXPORTAR CONVERSACIONES (para análisis) ───────────────────────────────
app.get('/admin/exportar', (req, res) => {
  let dias = parseInt(req.query.dias, 10);
  if (!Number.isFinite(dias) || dias < 1) dias = 3;
  if (dias > 90) dias = 90;

  const sinceIso = new Date(Date.now() - dias * 24 * 60 * 60 * 1000).toISOString();
  const filas = getMessagesDesde(sinceIso);

  // Agrupar por wa_id, conservando el orden cronológico ya dado por la consulta
  const porChat = {};
  for (const fila of filas) {
    if (!porChat[fila.wa_id]) porChat[fila.wa_id] = { nombre: fila.name, mensajes: [] };
    if (fila.name) porChat[fila.wa_id].nombre = fila.name; // por si el nombre se actualizó
    porChat[fila.wa_id].mensajes.push(fila);
  }
  const chatIds = Object.keys(porChat);

  const ahoraBolivia = toGMTMinus4(new Date().toISOString());
  const desdeBolivia  = toGMTMinus4(sinceIso);
  const totalMensajes = filas.length;

  let out = '';
  out += `EXPORTACIÓN DE CONVERSACIONES — AGENTE WHATSAPP SIC\n`;
  out += `Generado: ${ahoraBolivia.fecha} ${ahoraBolivia.hora} (hora Bolivia, GMT-4)\n`;
  out += `Rango exportado: últimos ${dias} día${dias === 1 ? '' : 's'} (desde ${desdeBolivia.fecha} ${desdeBolivia.hora})\n`;
  out += `Conversaciones: ${chatIds.length} | Mensajes totales: ${totalMensajes}\n`;
  out += `${'='.repeat(64)}\n\n`;

  if (!chatIds.length) {
    out += '(No hay mensajes guardados en este período)\n';
  }

  for (const waId of chatIds) {
    const chat = porChat[waId];
    const nombre = chat.nombre || '(sin nombre)';
    out += `${'='.repeat(64)}\n`;
    out += `CONVERSACIÓN: +${waId} — ${nombre}\n`;
    out += `${'='.repeat(64)}\n`;
    for (const m of chat.mensajes) {
      const { fecha, hora } = toGMTMinus4(m.created_at);
      const quien = m.direction === 'out' ? 'BOT/VENDEDOR' : 'CLIENTE';
      const estado = (m.direction === 'out' && m.status) ? ` [${m.status}]` : '';
      const texto = (m.text || '[sin texto]').replace(/\n/g, ' ');
      out += `[${fecha} ${hora}] ${quien}${estado}: ${texto}\n`;
    }
    out += `\n`;
  }

  const nombreArchivo = `conversaciones_${dias}dias_${ahoraBolivia.fecha}.txt`;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${nombreArchivo}"`);
  res.send(out);
});

// ── BUSCAR POR TEMA → CSV de teléfonos (para retargeting) ─────────────────
// /admin/buscar?q=wifi                                  → todo el historial
// /admin/buscar?q=hiwifi,coldwifi&desde=2026-09-01&hasta=2026-10-31
// q: varias frases separadas por coma (OR). desde/hasta: opcionales, AAAA-MM-DD,
// hora Bolivia, ambos días incluidos.
// Busca en TODOS los mensajes guardados (cliente, bot y contexto de anuncio),
// sin distinguir mayúsculas ni tildes. Una fila por teléfono con el primer
// fragmento que coincidió dentro del rango (prioriza lo que escribió el
// cliente). Ordenado por fecha, lo más reciente primero.
// Solo lee la base; no modifica nada.
const EXCLUIR_DE_BUSQUEDA = new Set([NOTIFICAR_A, '59176317951']); // números propios

function normalizarConMapa(texto) {
  // Devuelve el texto en minúsculas y sin tildes, y para cada posición del
  // texto normalizado, la posición correspondiente en el original.
  let norm = '';
  const mapa = [];
  for (let i = 0; i < texto.length; i++) {
    const n = texto[i].normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    for (let k = 0; k < n.length; k++) { norm += n[k]; mapa.push(i); }
  }
  return { norm, mapa };
}

// 'AAAA-MM-DD' (día en Bolivia, GMT-4) → ISO UTC del inicio de ese día. null si no es válida.
function inicioDiaBoliviaIso(fecha) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(fecha || ''))) return null;
  const d = new Date(`${fecha}T00:00:00-04:00`);
  return isNaN(d) ? null : d.toISOString();
}

app.get('/admin/buscar', (req, res) => {
  const terminos = String(req.query.q || '')
    .split(',')
    .map(t => normalizarConMapa(t.trim()).norm)
    .filter(t => t.length >= 2);
  if (!terminos.length) return res.status(400).send('Falta el parámetro q (ej: /admin/buscar?q=wifi)');

  const desdeIso = inicioDiaBoliviaIso(req.query.desde) || '1970-01-01T00:00:00.000Z';
  const hastaIni = inicioDiaBoliviaIso(req.query.hasta);
  // "hasta" incluye todo ese día: límite = inicio del día siguiente (exclusivo)
  const hastaIso = hastaIni ? new Date(new Date(hastaIni).getTime() + 24 * 60 * 60 * 1000).toISOString() : null;

  const filas = getMessagesDesde(desdeIso);
  const porTel = {}; // wa_id → { fragmento, origen, fecha }

  for (const m of filas) {
    if (EXCLUIR_DE_BUSQUEDA.has(m.wa_id)) continue;
    if (hastaIso && m.created_at >= hastaIso) continue;
    const original = m.text || '';
    if (!original) continue;
    const { norm, mapa } = normalizarConMapa(original);
    let pos = -1, largo = 0;
    for (const t of terminos) {
      const p = norm.indexOf(t);
      if (p !== -1 && (pos === -1 || p < pos)) { pos = p; largo = t.length; }
    }
    if (pos === -1) continue;

    const previo = porTel[m.wa_id];
    // Ya hay coincidencia del cliente, o ya hay una del bot y esta también es del bot → no reemplazar
    if (previo && (previo.origen === 'cliente' || m.direction !== 'in')) continue;

    const ini = Math.max(0, mapa[pos] - 60);
    const fin = Math.min(original.length, mapa[pos + largo - 1] + 1 + 60);
    const fragmento = (ini > 0 ? '…' : '') + original.slice(ini, fin).replace(/\s+/g, ' ').trim() + (fin < original.length ? '…' : '');
    porTel[m.wa_id] = { fragmento, origen: m.direction === 'in' ? 'cliente' : 'bot', fecha: m.created_at };
  }

  // Más reciente primero
  const ordenados = Object.entries(porTel).sort((a, b) => b[1].fecha.localeCompare(a[1].fecha));

  const esc = s => `"${String(s || '').replace(/"/g, '""')}"`;
  const lineas = ['telefono,fecha,hora,origen,fragmento'];
  for (const [waId, r] of ordenados) {
    const { fecha, hora } = toGMTMinus4(r.fecha);
    lineas.push(`+${waId},${fecha},${hora},${r.origen},${esc(r.fragmento)}`);
  }

  const slug = terminos.join('_').replace(/[^a-z0-9_]+/g, '').slice(0, 40) || 'busqueda';
  const rango = (req.query.desde || req.query.hasta) ? `_${req.query.desde || 'inicio'}_a_${req.query.hasta || 'hoy'}` : '';
  const nombreArchivo = `telefonos_${slug}${rango.replace(/[^0-9a-z_-]/gi, '')}.csv`;
  console.log(`🔎 Búsqueda "${terminos.join(', ')}"${rango}: ${ordenados.length} teléfonos`);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${nombreArchivo}"`);
  res.send('﻿' + lineas.join('\n')); // BOM para que Excel lea bien las tildes
});

// ── CHAT INDIVIDUAL ───────────────────────────────────────────────────────
app.get('/chat/:wa_id', (req, res) => {
  const waId = req.params.wa_id;
  const estaPausado = pausados.has(waId);
  const messages = getMessages(waId);
  const grupos = {};
  for (const msg of messages) {
    const { fecha } = toGMTMinus4(msg.created_at);
    if (!grupos[fecha]) grupos[fecha] = [];
    grupos[fecha].push(msg);
  }
  const dias = Object.keys(grupos).sort();

  let html = `<!DOCTYPE html>
<html><head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>Chat ${escapeHtml(waId)}</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:Arial,sans-serif;background:#e5ddd5;min-height:100vh;display:flex;flex-direction:column}
    .header{background:#075e54;color:#fff;padding:12px 16px;display:flex;align-items:center;gap:12px;position:sticky;top:0;z-index:10}
    .back{color:#fff;text-decoration:none;font-size:20px;line-height:1}
    .avatar{width:38px;height:38px;border-radius:50%;background:#25D366;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:16px;flex-shrink:0}
    .header-info .name{font-weight:600;font-size:15px}
    .header-info .num{font-size:12px;opacity:.8}
    .messages{flex:1;padding:12px 16px;display:flex;flex-direction:column;gap:4px;max-width:700px;margin:0 auto;width:100%}
    .day-sep{text-align:center;margin:12px 0}
    .day-sep span{background:#fff;border-radius:8px;padding:4px 12px;font-size:12px;color:#666;box-shadow:0 1px 2px rgba(0,0,0,.1)}
    .bubble-wrap{display:flex}
    .bubble-wrap.out{justify-content:flex-end}
    .bubble{max-width:72%;padding:8px 12px;border-radius:12px;font-size:14px;line-height:1.5;word-wrap:break-word}
    .bubble.in{background:#fff;border-radius:2px 12px 12px 12px}
    .bubble.out{background:#dcf8c6;border-radius:12px 2px 12px 12px}
    .bubble-time{font-size:11px;color:#999;margin-top:4px;text-align:right}
    .reply-box{background:#fff;padding:12px 16px;border-top:1px solid #ddd;max-width:700px;margin:0 auto;width:100%}
    .reply-box textarea{width:100%;padding:10px;border:1px solid #ccc;border-radius:8px;resize:none;font-size:14px;font-family:Arial,sans-serif}
    .reply-box button{margin-top:8px;padding:10px 20px;border:none;border-radius:8px;background:#25D366;color:#111;font-weight:bold;cursor:pointer;font-size:14px}
    .reply-box button:hover{background:#1ebe57}
    .pause-btn{padding:10px;border:none;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;margin-bottom:8px;width:100%;transition:background .2s}
    .pause-btn.activo{background:#25D366;color:#fff}
    .pause-btn.pausado{background:#e53935;color:#fff}
  </style>
</head>
<body>
  <div class="header">
    <a class="back" href="/inbox">←</a>
    <div class="avatar">${escapeHtml((waId).charAt(0))}</div>
    <div class="header-info">
      <div class="name">+${escapeHtml(waId)}</div>
      <div class="num">WhatsApp</div>
    </div>
  </div>
  <div class="messages">`;

  if (!dias.length) {
    html += `<div style="text-align:center;color:#888;padding:40px">No hay mensajes guardados.</div>`;
  } else {
    for (const dia of dias) {
      html += `<div class="day-sep"><span>${fechaLegible(dia)}</span></div>`;
      for (const msg of grupos[dia]) {
        const dir = msg.direction === 'out' ? 'out' : 'in';
        const { hora } = toGMTMinus4(msg.created_at);
        const status = msg.status && dir === 'out' ? ` · ${escapeHtml(msg.status)}` : '';
        html += `
    <div class="bubble-wrap ${dir}">
      <div class="bubble ${dir}">
        <div>${escapeHtml(msg.text || '[sin texto]')}</div>
        <div class="bubble-time">${hora}${status}</div>
      </div>
    </div>`;
      }
    }
  }

  html += `
  </div>
  <div class="reply-box">
    <button id="pausaBtn" class="pause-btn ${estaPausado ? 'pausado' : 'activo'}" onclick="togglePausa()">${estaPausado ? '▶️ Devolver al bot (reanudar)' : '⏸️ Tomar control (pausar bot)'}</button>
    <form method="post" action="/reply/${encodeURIComponent(waId)}">
      <textarea name="text" rows="3" placeholder="Escribí una respuesta manual..."></textarea>
      <button type="submit">Enviar</button>
    </form>
  </div>
  <script>
    window.scrollTo(0, document.body.scrollHeight);
    let botPausado = ${estaPausado ? 'true' : 'false'};
    async function togglePausa() {
      const btn = document.getElementById('pausaBtn');
      const res = await fetch('/admin/pausar/${escapeHtml(waId)}', {method:'POST'});
      const data = await res.json();
      botPausado = data.pausado;
      if (botPausado) {
        btn.textContent = '▶️ Devolver al bot (reanudar)';
        btn.className = 'pause-btn pausado';
      } else {
        btn.textContent = '⏸️ Tomar control (pausar bot)';
        btn.className = 'pause-btn activo';
      }
    }
  </script>
</body></html>`;
  res.send(html);
});

// ── REPLY MANUAL ──────────────────────────────────────────────────────────
app.post('/reply/:wa_id', async (req, res) => {
  const waId = req.params.wa_id;
  const text = (req.body.text || '').trim();
  if (!text) return res.redirect(`/chat/${encodeURIComponent(waId)}`);
  try {
    const result = await enviarMensaje(waId, text);
    const metaMessageId = extractMetaMessageId(result);
    saveOutgoing({ waId, text, metaMessageId, status: 'sent' });
    // Rehidratar primero por si la RAM está vacía (ej. después de un redeploy),
    // y agregar la respuesta manual sin romper la alternancia de roles que
    // exige la API: si el último turno ya es del assistant, se fusionan.
    rehidratarConversacion(waId);
    const historialReply = conversaciones[waId];
    const ultimoReply = historialReply[historialReply.length - 1];
    if (ultimoReply && ultimoReply.role === 'assistant') {
      ultimoReply.content += '\n' + text;
    } else if (historialReply.length) {
      historialReply.push({ role: 'assistant', content: text });
    }
    // Si el historial quedó vacío (cliente sin mensajes en 7 días), no se
    // agrega nada: la API no acepta que la conversación empiece en assistant.
    // El mensaje ya quedó en la DB y se recuperará cuando el cliente escriba.
    truncateConversation(waId);
    return res.redirect(`/chat/${encodeURIComponent(waId)}`);
  } catch (err) {
    console.error('❌ Error enviando respuesta manual:', err.message);
    return res.status(500).send('Error enviando mensaje manual');
  }
});

// ── CONTROL MANUAL — pausar/reanudar bot por número ──────────────────────
app.post('/admin/pausar/:wa_id', (req, res) => {
  const waId = req.params.wa_id;
  if (pausados.has(waId)) {
    pausados.delete(waId);
    res.json({ pausado: false });
  } else {
    pausados.add(waId);
    if (pendingTimers[waId]) { clearTimeout(pendingTimers[waId]); delete pendingTimers[waId]; }
    if (pendingMessages[waId]) delete pendingMessages[waId];
    res.json({ pausado: true });
  }
});

// ── ADMIN CATÁLOGO ────────────────────────────────────────────────────────
app.get('/admin', (req, res) => {
  const items = getCatalogo();
  const msg = req.query.msg || '';

  let html = `<!DOCTYPE html>
<html><head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  <title>Catálogo — Admin</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:Arial,sans-serif;background:#f0f2f5;min-height:100vh}
    .header{background:#075e54;color:#fff;padding:14px 20px;display:flex;align-items:center;justify-content:space-between}
    .header h1{font-size:18px;font-weight:600}
    .header a{color:#fff;text-decoration:none;background:rgba(255,255,255,.2);padding:7px 14px;border-radius:6px;font-size:13px}
    .header a:hover{background:rgba(255,255,255,.3)}
    .container{max-width:900px;margin:20px auto;padding:0 12px}
    .alert{background:#d4edda;color:#155724;border:1px solid #c3e6cb;padding:12px 16px;border-radius:8px;margin-bottom:16px;font-size:14px}
    .card{background:#fff;border-radius:10px;box-shadow:0 1px 3px rgba(0,0,0,.12);margin-bottom:16px;overflow:hidden}
    .card-header{background:#f8f9fa;padding:12px 16px;border-bottom:1px solid #eee;display:flex;justify-content:space-between;align-items:center}
    .card-header h2{font-size:15px;color:#333}
    .stock-si{color:#28a745;font-weight:700;font-size:12px;background:#d4edda;padding:2px 8px;border-radius:10px}
    .stock-no{color:#dc3545;font-weight:700;font-size:12px;background:#f8d7da;padding:2px 8px;border-radius:10px}
    .card-body{padding:16px}
    .precio{font-size:18px;font-weight:700;color:#075e54;margin-bottom:8px}
    .desc{font-size:13px;color:#555;line-height:1.5;margin-bottom:14px}
    .btn-row{display:flex;gap:8px}
    .btn{padding:7px 16px;border:none;border-radius:6px;font-size:13px;cursor:pointer;font-weight:600}
    .btn-edit{background:#075e54;color:#fff}
    .btn-edit:hover{background:#064d45}
    .btn-del{background:#dc3545;color:#fff}
    .btn-del:hover{background:#c82333}
    .new-card{background:#fff;border-radius:10px;box-shadow:0 1px 3px rgba(0,0,0,.12);padding:20px;margin-bottom:24px}
    .new-card h2{font-size:15px;color:#333;margin-bottom:16px;padding-bottom:10px;border-bottom:1px solid #eee}
    .form-group{margin-bottom:14px}
    .form-group label{display:block;font-size:12px;font-weight:600;color:#555;margin-bottom:5px;text-transform:uppercase}
    .form-group input,.form-group textarea,.form-group select{width:100%;padding:9px 12px;border:1px solid #ddd;border-radius:6px;font-size:14px;font-family:Arial,sans-serif}
    .form-group textarea{resize:vertical;min-height:80px}
    .form-group input:focus,.form-group textarea:focus,.form-group select:focus{outline:none;border-color:#075e54}
    .btn-save{background:#075e54;color:#fff;padding:10px 24px;border:none;border-radius:6px;font-size:14px;font-weight:600;cursor:pointer;width:100%}
    .btn-save:hover{background:#064d45}
    .modal-overlay{display:none;position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:100;align-items:center;justify-content:center}
    .modal-overlay.open{display:flex}
    .modal{background:#fff;border-radius:12px;padding:24px;width:90%;max-width:560px;max-height:90vh;overflow-y:auto}
    .modal h2{font-size:16px;margin-bottom:16px;padding-bottom:10px;border-bottom:1px solid #eee}
    .modal-btns{display:flex;gap:8px;margin-top:16px}
    .btn-cancel{background:#eee;color:#333;padding:9px 20px;border:none;border-radius:6px;font-size:14px;cursor:pointer;font-weight:600}
  </style>
</head>
<body>
  <div class="header">
    <h1>⚙️ Gestión de Catálogo</h1>
    <a href="/inbox">← Bandeja</a>
  </div>
  <div class="container">`;

  if (msg) html += `<div class="alert">✅ ${escapeHtml(msg)}</div>`;

  // Selector de modelo de Claude
  html += `
    <div class="new-card">
      <h2>🤖 Modelo de Claude</h2>
      <form method="post" action="/admin/modelo">
        <div class="form-group">
          <label>Modelo que responde en WhatsApp</label>
          <select name="modelo">
            <option value="haiku"${modeloActivo === 'haiku' ? ' selected' : ''}>Haiku — rápido y económico</option>
            <option value="sonnet"${modeloActivo === 'sonnet' ? ' selected' : ''}>Sonnet — más preciso</option>
          </select>
        </div>
        <button type="submit" class="btn-save">Guardar modelo</button>
      </form>
    </div>`;

  // Formulario nuevo producto
  html += `
    <div class="new-card">
      <h2>➕ Agregar nuevo equipo</h2>
      <form method="post" action="/admin/nuevo">
        <div class="form-group">
          <label>Nombre del equipo</label>
          <input type="text" name="nombre" required placeholder="Ej: ZARANDA MANUAL CM-10">
        </div>
        <div class="form-group">
          <label>Precio</label>
          <input type="text" name="precio" required placeholder="Ej: 5.000 Bolivianos">
        </div>
        <div class="form-group">
          <label>Stock</label>
          <select name="stock">
            <option value="SI">SI — Disponible</option>
            <option value="NO">NO — Fabricando</option>
          </select>
        </div>
        <div class="form-group">
          <label>Descripción</label>
          <textarea name="descripcion" required placeholder="Características, especificaciones, usos..."></textarea>
        </div>
        <button type="submit" class="btn-save">Guardar equipo</button>
      </form>
    </div>

    <div class="new-card">
      <h2>📦 Equipos actuales (${items.length})</h2>
    </div>`;

  // Lista de productos
  for (const item of items) {
    html += `
    <div class="card">
      <div class="card-header">
        <h2>${escapeHtml(item.nombre)}</h2>
        <span class="stock-${item.stock.toLowerCase()}">${escapeHtml(item.stock) === 'SI' ? '✓ En stock' : '✗ Fabricando'}</span>
      </div>
      <div class="card-body">
        <div class="precio">${escapeHtml(item.precio)}</div>
        <div class="desc">${escapeHtml(item.descripcion)}</div>
        <div class="btn-row">
          <button class="btn btn-edit" data-id="${item.id}" data-nombre="${escapeDataAttr(item.nombre)}" data-precio="${escapeDataAttr(item.precio)}" data-stock="${escapeDataAttr(item.stock)}" data-desc="${escapeDataAttr(item.descripcion)}">✏️ Editar</button>
          <form method="post" action="/admin/eliminar" style="display:inline" onsubmit="return confirm('¿Eliminar ${escapeAttr(item.nombre)}?')">
            <input type="hidden" name="id" value="${item.id}">
            <button type="submit" class="btn btn-del">🗑 Eliminar</button>
          </form>
        </div>
      </div>
    </div>`;
  }

  // Modal de edición
  html += `
  </div>

  <div class="modal-overlay" id="modalOverlay">
    <div class="modal">
      <h2>✏️ Editar equipo</h2>
      <form method="post" action="/admin/editar">
        <input type="hidden" name="id" id="editId">
        <div class="form-group">
          <label>Nombre del equipo</label>
          <input type="text" name="nombre" id="editNombre" required>
        </div>
        <div class="form-group">
          <label>Precio</label>
          <input type="text" name="precio" id="editPrecio" required>
        </div>
        <div class="form-group">
          <label>Stock</label>
          <select name="stock" id="editStock">
            <option value="SI">SI — Disponible</option>
            <option value="NO">NO — Fabricando</option>
          </select>
        </div>
        <div class="form-group">
          <label>Descripción</label>
          <textarea name="descripcion" id="editDesc" required></textarea>
        </div>
        <div class="modal-btns">
          <button type="submit" class="btn-save" style="flex:1">Guardar cambios</button>
          <button type="button" class="btn-cancel" onclick="cerrarEditor()">Cancelar</button>
        </div>
      </form>
    </div>
  </div>

  <script>
    function abrirEditor(id, nombre, precio, stock, desc) {
      document.getElementById('editId').value = id;
      document.getElementById('editNombre').value = nombre;
      document.getElementById('editPrecio').value = precio;
      document.getElementById('editStock').value = stock;
      document.getElementById('editDesc').value = desc;
      document.getElementById('modalOverlay').classList.add('open');
    }
    function cerrarEditor() {
      document.getElementById('modalOverlay').classList.remove('open');
    }
    document.getElementById('modalOverlay').addEventListener('click', function(e) {
      if (e.target === this) cerrarEditor();
    });
    // Engancha cada botón "Editar" leyendo sus data-* en vez de pasar los
    // datos crudos dentro de un onclick (eso se rompía con descripciones
    // multilínea o con apóstrofes).
    document.querySelectorAll('.btn-edit').forEach(function (btn) {
      btn.addEventListener('click', function () {
        abrirEditor(
          this.dataset.id,
          this.dataset.nombre,
          this.dataset.precio,
          this.dataset.stock,
          this.dataset.desc
        );
      });
    });
  </script>
</body></html>`;

  res.send(html);
});

app.post('/admin/modelo', (req, res) => {
  const { modelo } = req.body;
  if (!MODELOS[modelo]) return res.redirect('/admin?msg=Error+modelo+invalido');
  modeloActivo = modelo;
  res.redirect(`/admin?msg=Modelo+actualizado+a+${modelo.toUpperCase()}`);
});

app.post('/admin/editar', (req, res) => {
  const { id, nombre, precio, stock, descripcion } = req.body;
  if (!id || !nombre || !precio || !descripcion) return res.redirect('/admin?msg=Error+faltan+datos');
  updateProducto({ id, nombre: nombre.trim(), precio: precio.trim(), stock: stock || 'SI', descripcion: descripcion.trim() });
  res.redirect('/admin?msg=Equipo+actualizado+correctamente');
});

app.post('/admin/nuevo', (req, res) => {
  const { nombre, precio, stock, descripcion } = req.body;
  if (!nombre || !precio || !descripcion) return res.redirect('/admin?msg=Error+faltan+datos');
  insertProducto({ nombre: nombre.trim(), precio: precio.trim(), stock: stock || 'SI', descripcion: descripcion.trim() });
  res.redirect('/admin?msg=Equipo+agregado+correctamente');
});

app.post('/admin/eliminar', (req, res) => {
  const { id } = req.body;
  if (!id) return res.redirect('/admin');
  deleteProducto(id);
  res.redirect('/admin?msg=Equipo+eliminado');
});

// ── WEBHOOK ───────────────────────────────────────────────────────────────
app.post('/webhook', async (req, res) => {
  res.sendStatus(200);
  try {
    const entries = req.body.entry || [];
    for (const entry of entries) {
      for (const change of (entry.changes || [])) {
        const value = change.value || {};
        const contacts = value.contacts || [];
        const messages = value.messages || [];
        const statuses = value.statuses || [];
        const contactName = contacts[0]?.profile?.name || null;

        for (const st of statuses) {
          if (st?.id && st?.status) updateStatus(st.id, st.status);
          // Registrar el motivo cuando Meta no pudo entregar un mensaje (incluye avisos al dueño)
          if (st?.status === 'failed') console.error(`❌ Meta no entregó el mensaje ${st.id} a ${st.recipient_id}:`, JSON.stringify(st.errors || []));
        }

        for (const msg of messages) {
          const from = msg.from;
          const messageId = msg.id;
          if (!from) continue;

          // Cada mensaje se procesa en su propio try/catch: si algo falla por
          // cualquier motivo, el cliente recibe un aviso en vez de silencio total,
          // y el resto de los mensajes del lote no se ven afectados.
          try {
            // ── COMPROBANTE DE PAGO (foto o PDF) de quien avisó un pago de optiMAX PRO: va al dueño ──
            if ((msg.type === 'image' || msg.type === 'document') && from !== NOTIFICAR_A) {
              const pie = msg.image?.caption || msg.document?.caption || '';
              const tokPago = licP.esPago(pie);
              if (tokPago) {                                   // mandó el aviso escrito al pie de la foto
                const r = servicioPwa.recibirPago(from, contactName, tokPago);
                const res = await enviarMensaje(from, r);
                saveOutgoing({ waId: from, text: r, metaMessageId: extractMetaMessageId(res), status: 'sent' });
              }
              const ordComp = servicioPwa.ordenDeComprobante(from);
              if (ordComp) {
                const t = licP.textoOrden(ordComp.id);
                saveIncoming({ waId: from, name: contactName, text: `[Comprobante ${t}]${pie ? ' ' + pie : ''}`, metaMessageId: messageId });
                let replyText;
                try {
                  await reenviarComprobante(ordComp, msg);
                  almacenPwa.sumarComprobante(ordComp.id);
                  console.log(`📎 PWA: comprobante de ${t} reenviado al dueño`);
                  replyText = `✓ Recibimos el comprobante de la orden ${t}. Cuando confirmemos el pago te avisamos y la PRO se activa sola.`;
                } catch (err) {
                  console.error(`❌ No se pudo reenviar el comprobante de ${t}:`, err.message);
                  try { await enviarMensaje(NOTIFICAR_A, `📎 ${from} mandó un comprobante de ${t} pero no se pudo reenviar: miralo en /inbox.`); } catch {}
                  replyText = `✓ Recibimos el comprobante de la orden ${t}.`;
                }
                const res = await enviarMensaje(from, replyText);
                saveOutgoing({ waId: from, text: replyText, metaMessageId: extractMetaMessageId(res), status: 'sent' });
                continue;
              }
              if (tokPago) continue;
            }

            if (msg.type === 'audio') {
              const audioMediaId = msg.audio?.id;
              if (audioMediaId && OPENAI_API_KEY) {
                try {
                  console.log('🎤 Transcribiendo audio de ' + from + '...');
                  const transcripcion = await transcribirAudio(audioMediaId);
                  console.log('📝 Transcripción: ' + transcripcion);
                  saveIncoming({ waId: from, name: contactName, text: '[Audio] ' + transcripcion, metaMessageId: messageId });
                  // Procesar la transcripción directamente como texto
                  // (no reasignamos msg porque es const — usamos el texto directo)
                  const textoAudio = transcripcion;

                  if (!conversaciones[from]) conversaciones[from] = [];
                  conversaciones[from].push({ role: 'user', content: textoAudio });
                  truncateConversation(from);

                  if (pausados.has(from)) {
                    // pausado — ya guardado, no responder
                  } else if (from === NOTIFICAR_A) {
                    // dueño — respuesta instantánea
                    if (!pendingMessages[from]) pendingMessages[from] = [];
                    pendingMessages[from].push({ text: textoAudio, contactName, messageId });
                    await procesarMensajes(from);
                  } else {
                    // cliente normal — debounce
                    if (!pendingMessages[from]) pendingMessages[from] = [];
                    pendingMessages[from].push({ text: textoAudio, contactName, messageId });
                    if (pendingTimers[from]) clearTimeout(pendingTimers[from]);
                    pendingTimers[from] = setTimeout(() => {
                      delete pendingTimers[from];
                      procesarMensajes(from).catch(err =>
                        console.error('❌ Error en debounce handler de ' + from + ':', err.message)
                      );
                    }, DEBOUNCE_MS);
                  }
                  continue;
                } catch (err) {
                  console.error('❌ Error transcribiendo audio:', err.message);
                  saveIncoming({ waId: from, name: contactName, text: '[Audio — error transcripción]', metaMessageId: messageId });
                  const replyText = 'No pude escuchar el audio. ¿Podés escribirme tu consulta?';
                  const result = await enviarMensaje(from, replyText);
                  saveOutgoing({ waId: from, text: replyText, metaMessageId: extractMetaMessageId(result), status: 'sent' });
                  continue;
                }
              } else {
                saveIncoming({ waId: from, name: contactName, text: '[Audio recibido]', metaMessageId: messageId });
                const replyText = 'En este momento no puedo escuchar audios. Escribime tu consulta y te respondo enseguida 😊';
                const result = await enviarMensaje(from, replyText);
                saveOutgoing({ waId: from, text: replyText, metaMessageId: extractMetaMessageId(result), status: 'sent' });
                continue;
              }
            }

            // ── BOTONES DEL AVISO DE COMPRA (Confirmar / Rechazar), solo del dueño ──
            if (msg.type === 'interactive' && from === NOTIFICAR_A) {
              const idBoton = msg.interactive?.button_reply?.id || '';
              const b = idBoton.match(/^pwa_(ok|no):(\d+)$/);
              if (b) {
                await manejarComandoOrden(`/${b[1]} ${b[2]}`);
                continue;
              }
            }

            if (msg.type !== 'text') {
              saveIncoming({ waId: from, name: contactName, text: `[Mensaje ${msg.type || 'no soportado'} recibido]`, metaMessageId: messageId });
              const replyText = 'Solo puedo responder mensajes de texto por ahora. Escribime tu consulta 😊';
              const result = await enviarMensaje(from, replyText);
              saveOutgoing({ waId: from, text: replyText, metaMessageId: extractMetaMessageId(result), status: 'sent' });
              continue;
            }

            let text = msg.text?.body || '';
            console.log(`📩 Mensaje de ${from}: ${text}`);

            // ── ACTIVAR optiMAX PRO EN UN EQUIPO (PWA): el mensaje que abre «Entrar con WhatsApp» ──
            // Llega de cualquier número; no pasa por el modelo. Se guarda en el inbox para verlo.
            // ── AVISO DE PAGO desde la app («Pagué optiMAX Taller PRO · orden OM-1048 · ABCD-EFGH»): sin el modelo ──
            const tokenPago = licP.esPago(text);
            if (tokenPago) {
              saveIncoming({ waId: from, name: contactName, text, metaMessageId: messageId });
              const replyText = servicioPwa.recibirPago(from, contactName, tokenPago);
              const result = await enviarMensaje(from, replyText);
              saveOutgoing({ waId: from, text: replyText, metaMessageId: extractMetaMessageId(result), status: 'sent' });
              continue;
            }

            const tokenPwa = licP.esIngreso(text);
            if (tokenPwa) {
              saveIncoming({ waId: from, name: contactName, text, metaMessageId: messageId });
              const replyText = servicioPwa.recibirIngreso(from, tokenPwa);
              const result = await enviarMensaje(from, replyText);
              saveOutgoing({ waId: from, text: replyText, metaMessageId: extractMetaMessageId(result), status: 'sent' });
              continue;
            }

            // ── COMANDOS DE CLAVES optiMAX (solo desde el número del dueño) ──
            // No pasan por el modelo ni se guardan en el historial del chat.
            if (from === NOTIFICAR_A && /^\/claves?(\s|$)/i.test(text.trim())) {
              await manejarComandoClave(text.trim());
              continue;
            }

            // ── COMANDOS DE CLAVES optiTACH (solo desde el número del dueño) ──
            if (from === NOTIFICAR_A && /^\/tachs?(\s|$)/i.test(text.trim())) {
              await manejarComandoTach(text.trim());
              continue;
            }

            // ── COMANDOS DE CLAVES optiMAX PARA EL CELULAR (solo desde el número del dueño) ──
            if (from === NOTIFICAR_A && /^\/pwa(s|baja)?(\s|$)/i.test(text.trim())) {
              await manejarComandoPwa(text.trim());
              continue;
            }

            // ── ÓRDENES DE COMPRA DESDE LA APP: /ok 1048, /no 1048, /ordenes (solo desde el número del dueño) ──
            if (from === NOTIFICAR_A && /^\/(ok|no|ordenes|órdenes)(\s|$)/i.test(text.trim())) {
              await manejarComandoOrden(text.trim());
              continue;
            }

            // ── CONTEXTO DE ANUNCIO (Click-to-WhatsApp) ──────────────────
            // Si el mensaje llega desde un anuncio de Facebook/Instagram, Meta
            // incluye msg.referral con el titular y texto del anuncio. Se
            // antepone como nota interna para que el bot sepa de qué producto
            // habla el cliente sin volver a preguntar. El prompt tiene una
            // regla que le indica al modelo que esa nota no la escribió el
            // cliente y que nunca debe mencionarla.
            try {
              const ref = msg.referral;
              const origenHiwifi = hwOrigen(ref);
              if (ref && (ref.headline || ref.body || ref.source_url || origenHiwifi)) {
                const partes = [];
                if (origenHiwifi) partes.push(`Origen HiWIFI: ${origenHiwifi.tipo}; ID anuncio: ${/^\d+$/.test(origenHiwifi.id) ? origenHiwifi.id : 'sin-id'}; ${origenHiwifi.nombre}`);
                if (ref.headline) partes.push(`"${ref.headline}"`);
                if (ref.body) partes.push(ref.body.slice(0, 200));
                const detalle = partes.length ? ` Anuncio: ${partes.join(' — ')}.` : '';
                text = `[Contexto interno: el cliente llegó haciendo clic en un anuncio de Facebook/Instagram.${detalle}] ${text}`;
                console.log(`📣 Referral de anuncio detectado para ${from}`);
              }
            } catch (err) {
              console.error(`❌ Error leyendo referral de ${from} (no crítico):`, err.message);
            }

            // ── REHIDRATAR HISTORIAL (si la RAM está vacía, ej. redeploy) ─
            // Debe ejecutarse ANTES de saveIncoming para que el mensaje
            // actual no aparezca duplicado en el historial reconstruido.
            rehidratarConversacion(from);

            saveIncoming({ waId: from, name: contactName, text, metaMessageId: messageId });

            // ── CONTROL MANUAL: si el número está pausado, guardar y no responder ──
            if (pausados.has(from)) {
              console.log(`⏸️ Bot pausado para ${from} — mensaje guardado sin responder`);
              continue;
            }

            // ── DEBOUNCE: acumular mensajes y esperar antes de procesar ──
            // NOTIFICAR_A (el dueño) responde al instante siempre.
            if (from === NOTIFICAR_A) {
              // Respuesta instantánea para el dueño — sin debounce
              // Se agrega directo a pendingMessages para que procesarMensajes tenga el lote
              if (!pendingMessages[from]) pendingMessages[from] = [];
              pendingMessages[from].push({ text, contactName, messageId });
              if (!conversaciones[from]) conversaciones[from] = [];
              truncateConversation(from);
              await procesarMensajes(from);
            } else {
              // Para todos los demás: acumular y reiniciar el timer
              if (!pendingMessages[from]) pendingMessages[from] = [];
              pendingMessages[from].push({ text, contactName, messageId });
              if (pendingTimers[from]) clearTimeout(pendingTimers[from]);
              pendingTimers[from] = setTimeout(() => {
                delete pendingTimers[from];
                procesarMensajes(from).catch(err =>
                  console.error(`❌ Error en debounce handler de ${from}:`, err.message)
                );
              }, DEBOUNCE_MS);
            }
          } catch (err) {
            console.error(`❌ Error procesando mensaje de ${from}:`, err.message);
            try {
              const fallback = 'Disculpá, soy un asistente vitrual, tuve un problema técnico procesando tu mensaje. ¿Podés escribir al 76317951?. Gracias';
              const r = await enviarMensaje(from, fallback);
              saveOutgoing({ waId: from, text: fallback, metaMessageId: extractMetaMessageId(r), status: 'sent' });
            } catch (err2) {
              console.error(`❌ Error mandando el aviso de fallback a ${from}:`, err2.message);
            }
          }
        }
      }
    }
  } catch (err) {
    console.error('❌ Error:', err.message);
  }
});

// ── DEBOUNCE ─────────────────────────────────────────────────────────────
// Agrupa mensajes seguidos del mismo número antes de llamar a Claude.
// El número NOTIFICAR_A (el dueño) siempre responde al instante.
const DEBOUNCE_MS = 2 * 60 * 1000; // 2 minutos
const pendingTimers   = {}; // { waId: timeoutId }
const pendingMessages = {}; // { waId: [{ text, contactName, messageId }] }

// ── ANTI-REPETICIÓN ──────────────────────────────────────────────────────
// Si el cliente manda exactamente el mismo mensaje que ya le respondimos
// (típico: tocó dos veces el botón del anuncio y llega el prefill duplicado),
// no volvemos a llamar a Claude ni repetimos el gancho — respondemos corto.
// La normalización quita el prefijo [Contexto interno...] del referral,
// tildes, mayúsculas, puntuación y espacios extra para que "Mas informacion"
// y "más información" matcheen.
function normalizarParaComparar(txt) {
  return (txt || '')
    .replace(/^\[Contexto interno:[^\]]*\]\s*/i, '') // quitar nota de referral
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // quitar tildes
    .replace(/[¡!¿?.,;:]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// ── HIWIFI: flujo comercial, sin intervenir en licencias ni pagos ──
const HIWIFI_DEMO_URL = 'https://hiwifi.app/p/HW1?clave=demo';
const HIWIFI_ADS = {
  '120251830290850379': { tipo:'cold', nombre:'01 - ColdWiFi - Refrigeración' },
  '120251830291040379': { tipo:'ambiental', nombre:'02 - HiWiFi - Monitoreo ambiental' },
  '120251830291100379': { tipo:'plataforma', nombre:'03 - Plataforma' },
  '120251830291370379': { tipo:'bolivia', nombre:'04 - Presencia en Bolivia' },
};
const HIWIFI_GANCHOS = {
  cold:'¡Hola! 👋 ColdWiFi controla la temperatura de heladeras y cámaras frigoríficas con sonda externa, historial y alertas por Telegram.\n\n*700 Bs. Plataforma hiwifi.app incluida, sin abono mensual.*\n\n¿Qué equipo de refrigeración necesitás monitorear?',
  ambiental:'¡Hola! 👋 HiWIFI monitorea la temperatura y humedad de tus instalaciones desde cualquier lugar, con alertas y reportes.\n\n*650 Bs. Plataforma hiwifi.app incluida, sin abono mensual.*\n\n¿Qué ambiente necesitás monitorear?',
  temp:'¡Hola! 👋 TempWIFI monitorea la temperatura ambiental desde cualquier lugar, con historial y alertas por Telegram.\n\n*600 Bs. Plataforma hiwifi.app incluida, sin abono mensual.*\n\n¿Qué ambiente necesitás monitorear?',
  plataforma:'¡Hola! 👋 Con hiwifi.app podés monitorear tus instalaciones desde cualquier lugar, recibir alertas por Telegram y generar reportes con análisis de IA.\n\n*Pagás una sola vez por el equipo. Sin abono mensual.*\n\n📡 HiWIFI — temperatura y humedad: 650 Bs.\n🌡️ TempWIFI — temperatura ambiental: 600 Bs.\n❄️ ColdWiFi — refrigeración con sonda: 700 Bs.\n\n¿Qué necesitás monitorear?',
  bolivia:'¡Hola! 👋 Con hiwifi.app podés monitorear tus instalaciones desde cualquier lugar. Ya hay equipos instalados en El Alto, La Paz, Cochabamba, Tarija, Santa Cruz, Yacuiba y San Ignacio.\n\nHiWIFI: 650 Bs. · TempWIFI: 600 Bs. · ColdWiFi: 700 Bs.\n\n*Pagás una sola vez por el equipo. Sin abono mensual.*\n\n¿Qué necesitás monitorear?',
  logger:'¡Hola! 👋 El Datalogger registra temperatura y humedad localmente, sin internet. Podés descargar los datos estando cerca del equipo. Cuesta 495 Bs. ¿Dónde lo usarías?',
};
function hwNorm(s) { return String(s||'').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[¡!¿?.,;:]/g,' ').replace(/\s+/g,' ').trim(); }
function hwCliente(s) { return String(s||'').replace(/^\[Contexto interno:[^\]]*\][ \t]*/gm,'').trim(); }
function hwOrigen(ref) {
  if (!ref) return null;
  const id=String(ref.source_id||'');
  if (Object.prototype.hasOwnProperty.call(HIWIFI_ADS,id)) return { id,...HIWIFI_ADS[id] };
  const t=hwNorm((ref.headline||'')+' '+(ref.body||''));
  let tipo='';
  if (/tu camara frigorifica en tu celular|coldwi[\s-]?fi - refrigeracion/.test(t)) tipo='cold';
  else if (/temperatura y humedad estes donde estes|hiwi[\s-]?fi - monitoreo ambiental/.test(t)) tipo='ambiental';
  else if (/mucho mas que un termometro wi[\s-]?fi/.test(t)) tipo='plataforma';
  else if (/tecnologia de monitoreo que ya funciona en bolivia|presencia en bolivia/.test(t)) tipo='bolivia';
  return tipo ? {id,tipo,nombre:Object.values(HIWIFI_ADS).find(x=>x.tipo===tipo).nombre} : null;
}
function hwNota(s) {
  const m=String(s||'').match(/^\[Contexto interno:[^\]]*?Origen HiWIFI: (cold|ambiental|plataforma|bolivia); ID anuncio: (\d+|sin-id)\b[^\]]*\]/m);
  return m ? {tipo:m[1],id:m[2]==='sin-id'?'':m[2],nombre:Object.values(HIWIFI_ADS).find(x=>x.tipo===m[1]).nombre} : null;
}
function hwTema(s) {
  const t=hwNorm(s);
  if (/\bcold[\s-]?wi[\s-]?fi\b/.test(t)) return 'cold';
  if (/\btemp[\s-]?wi[\s-]?fi\b/.test(t)) return 'temp';
  if (/\b(?:data[\s-]?)?logger\b/.test(t)) return 'logger';
  if (/\bhiwi[\s-]?fi app\b|\bplataforma (?:de monitoreo )?hiwi[\s-]?fi\b/.test(t)) return 'plataforma';
  if (/\bhiwi[\s-]?fi\b|\bhigrometro wi[\s-]?fi\b/.test(t)) return 'ambiental';
  return '';
}
function hwOtro(s) { return /\b(?:opti[\s-]?max|opti[\s-]?tach|sign[\s-]?forge|nesting|dxf|tacometro|zarandas?|clasificadoras?|trilladoras?|picadoras?|mh[\s-]?5|nivel digital)\b/.test(hwNorm(s)); }
function hwSaludo(s, termometro=false) {
  let t=hwNorm(s).replace(/^(?:hola|buenos dias|buenas tardes|buenas noches|buen dia|buenas)\s*/, '');
  t=t.replace(/^(?:quiero|quisiera|deseo|me gustaria|necesito|puedo tener|puede darme|podrian darme|me puede dar)\s+/, '').replace(/^(?:obtener|tener|recibir)\s+/, '');
  if (!t || /^(?:info|informacion|mas informacion|mas info|saber mas|me interesa|estoy interesado|estoy interesada|informes|detalles)$/.test(t)) return true;
  t=t.replace(/^(?:mas informacion|informacion|mas info|info|saber mas|me interesa|informes|detalles)(?:\s+(?:de|del|sobre|acerca de))?\s+/, '').replace(/^(?:la\s+)?(?:plataforma(?: de monitoreo)?\s+)?(?:el\s+)?/, '');
  return /^(?:hiwi[\s-]?fi(?: app)?|temp[\s-]?wi[\s-]?fi|cold[\s-]?wi[\s-]?fi|(?:data[\s-]?)?logger|higrometro wi[\s-]?fi)$/.test(t) || termometro && /^termometro wi[\s-]?fi$/.test(t);
}
function hwDemo(s) {
  const t=hwNorm(s);
  if (/\b(?:precio|cuanto|costo|cuesta|pagar|mensualidad|abono|gratis|gratuita|duracion|vence)\b/.test(t)) return false;
  return /^(?:la )?demo(?: por favor)?$/.test(t) || /\b(?:demo|demostracion|link|enlace|url)\b/.test(t) && /\b(?:ver|manda\w*|pasa\w*|envia\w*|mostra\w*|dame|quiero|necesito|comparti\w*|donde|tienes?|tienen|hay|puedo|abrir|otra vez)\b/.test(t) || /\b(?:ver|mirar|mostrar|veo|muestre)\b.{0,50}\b(?:en vivo|funcionando|datos en tiempo real)\b/.test(t);
}
function hwCompra(s) {
  const t=hwNorm(s);
  return /\b(?:cotiz\w*|presupuesto|factura|quiero comprar|quisiera comprar|voy a comprar|deseo comprar|necesito comprar|hacer (?:el |un )?pedido|quiero (?:pedir|encargar)|comprar (?:\d+|un|una|dos|tres|cuatro|cinco))\b/.test(t) || /\b(?:[2-9]\d*|1\d+|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+(?:equipos?|unidades?|sensores?|monitores?|cold[\s-]?wi[\s-]?fi|temp[\s-]?wi[\s-]?fi|hiwi[\s-]?fi)\b/.test(t);
}
function hwGuardar(from,k,v) {
  if (!flags[from]) flags[from]={};
  flags[from][k]=v;
  try {fs.writeFileSync(FLAGS_PATH,JSON.stringify(flags));} catch(err){console.error('Error guardando estado HiWIFI:',err.message);}
}
function hwVigente(from,k,h) { const d=flags[from]?.[k];return d&&typeof d.at==='number'&&Date.now()-d.at<h*3600000?d:null; }
function hwContexto(from,texto,hist) {
  const cliente=hwCliente(texto), explicito=hwTema(cliente), actual=hwNota(texto);
  if(hwOtro(cliente)&&!explicito) return null;
  // Un anuncio ajeno a HiWIFI abre su propio contexto: no heredar un producto viejo.
  if(/^\[Contexto interno:/m.test(texto)&&!actual&&!explicito) return null;
  let previo='', anterior=null;
  for(let i=hist.length-1;i>=0;i--) {
    const m=hist[i];if(m.role!=='user')continue;
    const limpio=hwCliente(m.content);
    if(hwOtro(limpio)&&!hwTema(limpio))break;
    if(!anterior)anterior=hwNota(m.content);
    if(!previo)previo=hwTema(limpio)||anterior?.tipo||'';
    if(previo&&anterior)break;
  }
  if(!actual&&!explicito&&!previo&&!anterior)return null;
  const origen=actual||anterior||(previo?hwVigente(from,'hiwifi_origen',168):null);
  const tipo=explicito&&explicito!=='plataforma'?explicito:(actual?.tipo||(explicito==='plataforma'?'plataforma':'')||previo||origen?.tipo||'plataforma');
  return {cliente,tipo,origen,actual};
}
function hwPrepararDemo(reply,ctx,ya) {
  const marca=reply.includes('[VER_DEMO]');
  let t=reply.replace(/\[VER_DEMO\]/g,'').trim();
  const logger=ctx.tipo==='logger'||(/\b(?:logger|datalogger)\b/i.test(t)&&!/\b(?:coldwifi|tempwifi|hiwifi\.app)\b/i.test(t)&&/\bsin internet\b/i.test(t));
  const enviar=!logger&&(hwDemo(ctx.cliente)||marca||(!ya&&!hwCompra(ctx.cliente)));
  t=t.replace(/\[[^\]\n]*\]\(https:\/\/hiwifi\.app\/p\/HW1\?clave=demo\)/g,HIWIFI_DEMO_URL);
  let visto=false;
  t=t.replace(/https:\/\/hiwifi\.app\/p\/HW1\?clave=demo/g,()=>{if(!enviar||visto)return '';visto=true;return HIWIFI_DEMO_URL;}).trim();
  if(!enviar)t=t.replace(/(?:👉\s*)?(?:mirá un equipo real funcionando|mirá cómo se ve en vivo|demo en vivo|demostración en vivo|hiwifi · datos públicos)\s*:\s*$/i,'').trim();
  if(enviar&&!visto)t+=(t?'\n\n':'')+'👉 Mirá un equipo real funcionando: '+HIWIFI_DEMO_URL;
  return t;
}

const GANCHO_TERMOMETRO = 'Hola 👋 El *TempWIFI* registra la temperatura todo el día y te avisa al celular si se sale de rango, sin anotar nada a mano. Cuesta 600 Bs.\n\nSi además necesitás medir humedad, está el *HiWIFI* (650 Bs), y para heladeras o cámaras frías el *ColdWiFi* con sonda (700 Bs).\n\n¿Dónde lo vas a usar?';
const RESPUESTA_REPETIDO = 'Te pasé la info justo arriba 🙂 ¿Quedó alguna duda o querés que te cuente algo más específico?';

async function procesarMensajes(from) {
  const lote = pendingMessages[from] || [];
  delete pendingMessages[from];
  if (!lote.length) return;

  // Unir todos los mensajes pendientes en un solo texto
  const contactName = lote[lote.length - 1].contactName;
  const textoCombinado = lote.map(m => m.text).join('\n');

  try {
    if (!conversaciones[from]) conversaciones[from] = [];

    // ── ANTI-REPETICIÓN: mismo mensaje que el anterior, ya respondido ──
    // Solo aplica si el último turno del historial es del asistente (o sea,
    // el mensaje anterior ya fue respondido) y el texto normalizado coincide.
    const hist = conversaciones[from];
    const hw = hwContexto(from,textoCombinado,hist);
    if(hw?.actual) hwGuardar(from,'hiwifi_origen',{...hw.actual,at:Date.now()});
    const hwGenerico=!!hw&&hwSaludo(hw.cliente);
    const hwNuevo=!!hw?.actual&&!hist.some(m=>{const o=m.role==='user'?hwNota(m.content):null;return o&&o.tipo===hw.actual.tipo&&o.id===hw.actual.id;});
    const hwLead=!!hw&&hwCompra(hw.cliente);
    const hwPideDemo=!!hw&&hwDemo(hw.cliente);
    const hwYaDemo=()=>hist.some(m=>m.role==='assistant'&&String(m.content).includes(HIWIFI_DEMO_URL))||!!hwVigente(from,'hiwifi_demo_enviado',168);
    const enviarTextoChat=async texto=>{
      const r=await enviarMensaje(from,texto);
      if(hw&&texto.includes(HIWIFI_DEMO_URL))hwGuardar(from,'hiwifi_demo_enviado',{at:Date.now()});
      return r;
    };
    if (hist.length >= 2 && hist[hist.length - 1].role === 'assistant') {
      const ultimoUser = [...hist].reverse().find(m => m.role === 'user');
      const normActual = normalizarParaComparar(textoCombinado);
      if (
        ultimoUser &&
        normActual.length > 0 &&
        normActual === normalizarParaComparar(ultimoUser.content) &&
        (!hw || (hwGenerico && !hwPideDemo && !hwLead && !hwNuevo))
      ) {
        console.log(`🔁 Mensaje repetido de ${from} — respuesta corta sin llamar al modelo`);
        conversaciones[from].push({ role: 'user', content: textoCombinado });
        conversaciones[from].push({ role: 'assistant', content: RESPUESTA_REPETIDO });
        truncateConversation(from);
        const result = await enviarMensaje(from, RESPUESTA_REPETIDO);
        saveOutgoing({ waId: from, text: RESPUESTA_REPETIDO, metaMessageId: extractMetaMessageId(result), status: 'sent' });
        return;
      }
    }
    // ── HIWIFI: presentación por anuncio antes del gancho antiguo ──
    if(hw&&hwGenerico&&!hwLead&&!hwPideDemo){
      const presentado=hist.some(m=>m.role==='assistant'&&/\b(?:hiwi[\s-]?fi|cold[\s-]?wi[\s-]?fi|temp[\s-]?wi[\s-]?fi|datalogger)\b/i.test(String(m.content)));
      if(hwNuevo||!presentado){
        const gancho=hwPrepararDemo(HIWIFI_GANCHOS[hw.tipo]||HIWIFI_GANCHOS.plataforma,hw,hwYaDemo()&&!hwNuevo);
        const r=await enviarTextoChat(gancho);
        conversaciones[from].push({role:'user',content:textoCombinado},{role:'assistant',content:gancho});
        truncateConversation(from);
        saveOutgoing({waId:from,text:gancho,metaMessageId:extractMetaMessageId(r),status:'sent'});
        return;
      }
    }

    // ── GANCHO FIJO: anuncio "Termómetro WiFi" (antes/después) ─────────
    // Se responde por código, sin llamar al modelo, para que el primer
    // mensaje sea siempre el mismo (el modelo tendía a usar el gancho
    // TEMPWIFI por la regla de "máximo 2 líneas"). Solo se usa una vez por
    // número y solo si el cliente no hizo una pregunta concreta; si pregunta
    // algo, sigue el flujo normal con el modelo.
    try {
      const textoCliente = textoCombinado.replace(/^\[Contexto interno:[^\]]*\]\s*/i, '').trim();
      const vieneDelAnuncio = /term[oó]metro\s*wi-?fi|anotando la temperatura a mano/i.test(textoCombinado);
      const esSaludoGenerico = hwSaludo(textoCliente,true);
      if (!hw && vieneDelAnuncio && esSaludoGenerico && !tieneFlag(from, 'gancho_termometro')) {
        marcarFlag(from, 'gancho_termometro');
        console.log(`🌡️ Gancho fijo Termómetro WiFi para ${from}`);
        conversaciones[from].push({ role: 'user', content: textoCombinado });
        conversaciones[from].push({ role: 'assistant', content: GANCHO_TERMOMETRO });
        truncateConversation(from);
        const result = await enviarMensaje(from, GANCHO_TERMOMETRO);
        saveOutgoing({ waId: from, text: GANCHO_TERMOMETRO, metaMessageId: extractMetaMessageId(result), status: 'sent' });
        return;
      }
    } catch (err) {
      console.error(`❌ Error en gancho Termómetro WiFi de ${from} (sigue flujo normal):`, err.message);
    }

    // ── optiTACH: marcar el número y responder el primer mensaje por código ──
    // Si es el saludo genérico (el mensaje precargado del anuncio) se manda
    // GANCHO_OPTITACH sin llamar al modelo, una sola vez por número. Si el
    // cliente ya trae una pregunta concreta, sigue el flujo normal con el
    // modelo, que ya tiene el bloque optiTACH en el prompt (flag 'optitach').
    try {
      if (REGEX_OPTITACH.test(textoCombinado)) {
        if (!tieneFlag(from, 'optitach')) {
          marcarFlag(from, 'optitach');
          console.log(`📱 Consulta optiTACH detectada para ${from}`);
        }
        const textoClienteTach = textoCombinado.replace(/^\[Contexto interno:[^\]]*\]\s*/i, '').trim();
        const saludoGenericoTach = !textoClienteTach.includes('?') && textoClienteTach.length <= 80;
        if (saludoGenericoTach && !tieneFlag(from, 'gancho_optitach')) {
          marcarFlag(from, 'gancho_optitach');
          console.log(`📱 Gancho fijo optiTACH para ${from}`);
          conversaciones[from].push({ role: 'user', content: textoCombinado });
          conversaciones[from].push({ role: 'assistant', content: GANCHO_OPTITACH });
          truncateConversation(from);
          const result = await enviarMensaje(from, GANCHO_OPTITACH);
          saveOutgoing({ waId: from, text: GANCHO_OPTITACH, metaMessageId: extractMetaMessageId(result), status: 'sent' });
          return;
        }
      }
    } catch (err) {
      console.error(`❌ Error en gancho optiTACH de ${from} (sigue flujo normal):`, err.message);
    }

    conversaciones[from].push({ role: 'user', content: textoCombinado });
    truncateConversation(from);

    // ── optiMAX: marcar el número la primera vez que consulta por el software
    // (incluye la nota de anuncio). Desde ahí el prompt suma la base optiMAX.
    // Si el número ya consulta por optiTACH, se exige una palabra explícita de
    // optiMAX: "software" o "programa" solos no alcanzan (evita mezclar bases).
    try {
      const detectaOptimax = tieneFlag(from, 'optitach')
        ? /opti-?max|gmsoftware|nesting|\bdxf\b/i.test(textoCombinado)
        : REGEX_OPTIMAX.test(textoCombinado);
      if (OPTIMAX_KB && !tieneFlag(from, 'optimax') && detectaOptimax) {
        marcarFlag(from, 'optimax');
        console.log(`💻 Consulta optiMAX detectada para ${from}`);
      }
    } catch (err) { console.error(`❌ Error detectando optiMAX de ${from} (no crítico):`, err.message); }

    const systemPrompt = buildSystemPrompt(from)+(hw?'\n\nCONTEXTO INTERNO HIWIFI: producto de referencia '+hw.tipo+'. Respondé la intención actual, no repitas gancho. Si pide otro modelo, priorizalo.':'');
    const respuesta = await ai.messages.create({
      model: MODELOS[modeloActivo],
      max_tokens: 500,
      system: systemPrompt,
      messages: conversaciones[from]
    });

    let reply = respuesta.content?.[0]?.text || 'Perdón, no pude responder bien. Escribime de nuevo por favor.';
    conversaciones[from].push({ role: 'assistant', content: reply });
    truncateConversation(from);

    // ── Lead caliente y derivación
    try {
      const pideMarcador = reply.includes('[LEAD_CALIENTE]');
      if (pideMarcador) reply = reply.replace('[LEAD_CALIENTE]', '').trim();

      const pideDerivacion = reply.includes('[DERIVACION]');
      if (pideDerivacion) reply = reply.replace('[DERIVACION]', '').trim();

      // [CONTACTAR]: compra definida — la empresa contacta al cliente desde el 76317951
      // (el cliente NO escribe). Doble seguridad: también se detecta por la frase,
      // por si el modelo olvidó el marcador.
      const pideContactarMarcador = reply.includes('[CONTACTAR]');
      if (pideContactarMarcador) reply = reply.replace('[CONTACTAR]', '').trim();
      const pideContactar = pideContactarMarcador
        || /(van|vamos) a (contactar|poner en contacto)|te contactar[eaá]|te contactamos|nos pon(dr)?emos en contacto/i.test(reply);

      // Si el bot detectó cierre de conversación, guardar en DB sin enviar nada al cliente
      const pideCierre = reply.includes('[CIERRE]');
      if (pideCierre && !(hw && (hwLead || hwPideDemo))) {
        reply = reply.replace('[CIERRE]', '').trim();
        // Guardar una respuesta vacía saliente para que el chat no quede marcado como pendiente
        saveOutgoing({ waId: from, text: '[Conversación cerrada]', metaMessageId: null, status: 'sent' });
        console.log(`✅ Cierre de conversación detectado para ${from} — sin respuesta al cliente`);
        return; // No enviar nada
      }

      if(hw)reply=reply.replace(/\[CIERRE\]/g,'').trim();
      const esOptimax = tieneFlag(from, 'optimax');
      const origenEtiqueta=hw?.origen?' | Anuncio: '+hw.origen.nombre+(hw.origen.id?' ('+hw.origen.id+')':''):'';
      const etiqueta = hw?' HiWIFI'+origenEtiqueta:(esOptimax ? ' optiMAX' : (tieneFlag(from, 'optitach') ? ' optiTACH' : ''));
      const pareceCotizacion = /cotiza|presupuesto|\bfactura\b|quiero comprar|hacer (el )?pedido/i.test(textoCombinado)
        || (esOptimax && /ya pagu[eé]|comprobante|\btxid\b|licencia pro|clave pro/i.test(textoCombinado));
      const leadPendiente=pideMarcador||(hw?hwLead:pareceCotizacion);
      if(leadPendiente&&(hw?!hwVigente(from,'hiwifi_lead_avisado',48):!tieneFlag(from,'lead_avisado'))){
        if(!hw)marcarFlag(from,'lead_avisado');
        const nombreContacto = contactName ? `${contactName} — ` : '';
        const avisoTexto = `🔥 Lead caliente${etiqueta}: ${nombreContacto}+${from}\nÚltimo mensaje: "${textoCombinado}"`;
        try { const rA = await enviarMensaje(NOTIFICAR_A, avisoTexto); if(hw)hwGuardar(from,'hiwifi_lead_avisado',{at:Date.now()}); console.log(`🔔 Aviso lead caliente enviado a ${NOTIFICAR_A} — id ${extractMetaMessageId(rA)}`); } catch (err) { console.error('❌ Error notificando lead caliente:', err.message); }
      }

      // Notificación de derivación — doble seguridad:
      // 1) el modelo puso [DERIVACION], o
      // 2) la respuesta contiene 76317951 o 77626675 (ventas optiMAX), por si el modelo olvidó el marcador
      const pareceDerivacion = /76317951|77626675/.test(reply);
      if (pideContactar) {
        // Aviso distinto al de derivación: acá el cliente queda esperando que lo contacten.
        const nombreContacto = contactName ? `${contactName} — ` : '';
        const ultimosCliente = (conversaciones[from] || [])
          .filter(m => m.role === 'user' && typeof m.content === 'string')
          .slice(-3)
          .map(m => `• ${m.content}`)
          .join('\n');
        const avisoContactar = `📞 CONTACTAR desde el 76317951${etiqueta}: ${nombreContacto}+${from}\nEl bot le prometió que lo contactan para coordinar la compra.\nÚltimos mensajes del cliente:\n${ultimosCliente || `• ${textoCombinado}`}`;
        try { const rA = await enviarMensaje(NOTIFICAR_A, avisoContactar); console.log(`🔔 Aviso CONTACTAR enviado a ${NOTIFICAR_A} — id ${extractMetaMessageId(rA)}`); } catch (err) { console.error('❌ Error notificando contacto pendiente:', err.message); }
      } else if (pideDerivacion || pareceDerivacion) {
        const nombreContacto = contactName ? `${contactName} — ` : '';
        const avisoDerivacion = `↗️ Derivación${etiqueta}: ${nombreContacto}+${from}\nÚltimo mensaje: "${textoCombinado}"`;
        try { const rA = await enviarMensaje(NOTIFICAR_A, avisoDerivacion); console.log(`🔔 Aviso derivación enviado a ${NOTIFICAR_A} — id ${extractMetaMessageId(rA)}`); } catch (err) { console.error('❌ Error notificando derivación:', err.message); }
      }
    } catch (err) { console.error('❌ Error en aviso de lead caliente (no afecta la respuesta al cliente):', err.message); }

    // ── Link demo HiWIFI ──
    try {
      if(hw){
        const anterior=conversaciones[from].slice(0,-1).some(m=>m.role==='assistant'&&String(m.content).includes(HIWIFI_DEMO_URL));
        reply=hwPrepararDemo(reply,hw,anterior||!!hwVigente(from,'hiwifi_demo_enviado',168));
      }else if(reply.includes('[VER_DEMO]')){
        reply=reply.replace('[VER_DEMO]','').trim();
        if(!reply.includes(HIWIFI_DEMO_URL))reply+='\n\n👉 Mirá un equipo real funcionando: '+HIWIFI_DEMO_URL;
      }
    }catch(err){console.error('Error agregando demo HiWIFI:',err.message);}

    // ── Enviar respuesta
    const marcasHw={'[FOLLETO_hiwifi]':'hiwifi','[FOLLETO_logger]':'logger','[FOLLETO_cold]':'cold','[FOLLETO_tempwifi]':'tempwifi'};
    const folletosHw=Object.entries(marcasHw).filter(([m])=>reply.includes(m));
    if(hw&&folletosHw.length&&!reply.includes('[ENVIAR_UBICACION]')){
      let texto=reply;
      for(const [m] of folletosHw)texto=texto.split(m).join('');
      texto=texto.trim();
      if(texto){const r=await enviarTextoChat(texto);saveOutgoing({waId:from,text:texto,metaMessageId:extractMetaMessageId(r),status:'sent'});}
      for(const [,nombre] of folletosHw){
        const r=await enviarImagen(from,FOLLETOS[nombre]);
        saveOutgoing({waId:from,text:'[Imagen: folleto '+nombre+']',metaMessageId:extractMetaMessageId(r),status:'sent'});
      }
    }else if (reply.includes('[ENVIAR_UBICACION]')) {
      const texto = reply.replace('[ENVIAR_UBICACION]', '').trim();
      if (texto) { const r = await enviarTextoChat(texto); saveOutgoing({ waId: from, text: texto, metaMessageId: extractMetaMessageId(r), status: 'sent' }); }
      const r2 = await enviarUbicacion(from);
      saveOutgoing({ waId: from, text: '[Ubicación enviada]', metaMessageId: extractMetaMessageId(r2), status: 'sent' });
    } else if (reply.includes('[FOLLETO_CLASIFICADORA]')) {
      const texto = reply.replace('[FOLLETO_CLASIFICADORA]', '').trim();
      if (texto) { const r = await enviarTextoChat(texto); saveOutgoing({ waId: from, text: texto, metaMessageId: extractMetaMessageId(r), status: 'sent' }); }
      const r2 = await enviarImagen(from, FOLLETOS.clasificadora);
      saveOutgoing({ waId: from, text: '[Imagen: folleto clasificadora]', metaMessageId: extractMetaMessageId(r2), status: 'sent' });
    } else if (reply.includes('[FOLLETO_MH5]')) {
      const texto = reply.replace('[FOLLETO_MH5]', '').trim();
      if (texto) { const r = await enviarTextoChat(texto); saveOutgoing({ waId: from, text: texto, metaMessageId: extractMetaMessageId(r), status: 'sent' }); }
      const r1 = await enviarImagen(from, FOLLETOS.mh5_1);
      saveOutgoing({ waId: from, text: '[Imagen: MH5 1]', metaMessageId: extractMetaMessageId(r1), status: 'sent' });
      const r2 = await enviarImagen(from, FOLLETOS.mh5_2);
      saveOutgoing({ waId: from, text: '[Imagen: MH5 2]', metaMessageId: extractMetaMessageId(r2), status: 'sent' });
    } else if (reply.includes('[FOLLETO_ZARANDA]')) {
      const texto = reply.replace('[FOLLETO_ZARANDA]', '').trim();
      if (texto) { const r = await enviarTextoChat(texto); saveOutgoing({ waId: from, text: texto, metaMessageId: extractMetaMessageId(r), status: 'sent' }); }
      const r2 = await enviarImagen(from, FOLLETOS.zaranda);
      saveOutgoing({ waId: from, text: '[Imagen: folleto zaranda]', metaMessageId: extractMetaMessageId(r2), status: 'sent' });
    } else if (reply.includes('[FOLLETO_NIVEL]')) {
      const texto = reply.replace('[FOLLETO_NIVEL]', '').trim();
      if (texto) { const r = await enviarTextoChat(texto); saveOutgoing({ waId: from, text: texto, metaMessageId: extractMetaMessageId(r), status: 'sent' }); }
      const r2 = await enviarImagen(from, FOLLETOS.nivel);
      saveOutgoing({ waId: from, text: '[Imagen: folleto nivel]', metaMessageId: extractMetaMessageId(r2), status: 'sent' });
    } else if (reply.includes('[FOLLETO_hiwifi]')) {
      const texto = reply.replace('[FOLLETO_hiwifi]', '').trim();
      if (texto) { const r = await enviarTextoChat(texto); saveOutgoing({ waId: from, text: texto, metaMessageId: extractMetaMessageId(r), status: 'sent' }); }
      const r2 = await enviarImagen(from, FOLLETOS.hiwifi);
      saveOutgoing({ waId: from, text: '[Imagen: folleto hiwifi]', metaMessageId: extractMetaMessageId(r2), status: 'sent' });
    } else if (reply.includes('[FOLLETO_logger]')) {
      const texto = reply.replace('[FOLLETO_logger]', '').trim();
      if (texto) { const r = await enviarTextoChat(texto); saveOutgoing({ waId: from, text: texto, metaMessageId: extractMetaMessageId(r), status: 'sent' }); }
      const r2 = await enviarImagen(from, FOLLETOS.logger);
      saveOutgoing({ waId: from, text: '[Imagen: folleto logger]', metaMessageId: extractMetaMessageId(r2), status: 'sent' });
    } else if (reply.includes('[FOLLETO_cold]')) {
      const texto = reply.replace('[FOLLETO_cold]', '').trim();
      if (texto) { const r = await enviarTextoChat(texto); saveOutgoing({ waId: from, text: texto, metaMessageId: extractMetaMessageId(r), status: 'sent' }); }
      const r2 = await enviarImagen(from, FOLLETOS.cold);
      saveOutgoing({ waId: from, text: '[Imagen: folleto cold wifi]', metaMessageId: extractMetaMessageId(r2), status: 'sent' });
    } else if (reply.includes('[FOLLETO_tempwifi]')) {
      const texto = reply.replace('[FOLLETO_tempwifi]', '').trim();
      if (texto) { const r = await enviarTextoChat(texto); saveOutgoing({ waId: from, text: texto, metaMessageId: extractMetaMessageId(r), status: 'sent' }); }
      const r2 = await enviarImagen(from, FOLLETOS.tempwifi);
      saveOutgoing({ waId: from, text: '[Imagen: folleto tempwifi]', metaMessageId: extractMetaMessageId(r2), status: 'sent' });
    } else {
      const r = await enviarTextoChat(reply);
      saveOutgoing({ waId: from, text: reply, metaMessageId: extractMetaMessageId(r), status: 'sent' });
    }

    if(hw){
      const ultimo=conversaciones[from]?.[conversaciones[from].length-1];
      if(ultimo?.role==='assistant')ultimo.content=reply.replace(/\[(?:VER_DEMO|LEAD_CALIENTE|DERIVACION|CONTACTAR|CIERRE|ENVIAR_UBICACION|FOLLETO_[^\]]+)\]/g,'').trim()||'[Material solicitado enviado]';
    }
    console.log(`✅ Respuesta enviada a ${from}`);
  } catch (err) {
    console.error(`❌ Error procesando mensaje de ${from}:`, err.message);
    try {
      const fallback = 'Disculpá, tuve un problema técnico procesando tu mensaje. ¿Podés escribirlo de nuevo?';
      const r = await enviarMensaje(from, fallback);
      saveOutgoing({ waId: from, text: fallback, metaMessageId: extractMetaMessageId(r), status: 'sent' });
    } catch (err2) {
      console.error(`❌ Error mandando el aviso de fallback a ${from}:`, err2.message);
    }
  }
}

// ── CLAVES optiMAX POR WHATSAPP ──────────────────────────────────────────
// /clave Nombre del cliente 7K3Q-WXPM-2HDA  → genera (o reenvía) la clave
//   El nombre es la primera línea sin el código; el código se busca en todo
//   el texto, así que se puede pegar debajo el mensaje entero del cliente.
// /claves [texto]  → busca ventas por cliente o código (vacío = últimas 10)
const AYUDA_CLAVE = 'Uso:\n/clave Nombre del cliente 7K3Q-WXPM-2HDA\n/claves juan (buscar ventas)\n/claves (últimas 10)';

function fechaCorta(iso) {
  const { fecha, hora } = toGMTMinus4(iso);
  const [y, m, d] = fecha.split('-');
  return `${d}/${m}/${y} ${hora}`;
}

async function manejarComandoClave(texto) {
  const responder = async (t) => {
    try { await enviarMensaje(NOTIFICAR_A, t); }
    catch (err) { console.error('❌ Error respondiendo comando de clave:', err.message); }
  };
  try {
    const m = texto.match(/^\/(claves?)(?:\s+([\s\S]*))?$/i);
    const cmd = m[1].toLowerCase();
    const resto = (m[2] || '').trim();

    if (cmd === 'claves') {
      const filas = buscarLicencias(resto, 10);
      if (!filas.length) return responder(resto ? `Sin ventas para «${resto}».` : 'Todavía no hay claves emitidas.');
      const total = contarLicencias();
      const lineas = filas.map(f => `${fechaCorta(f.fecha)} · ${f.cliente} · ${f.codigo_pc}`);
      await responder(`🔑 Ventas optiMAX (${filas.length}${resto ? '' : ` de ${total}`}):\n` + lineas.join('\n'));
      if (filas.length === 1) await responder(filas[0].clave);
      else await responder('Para reenviar una clave: /clave Nombre CODIGO');
      return;
    }

    // /clave
    const cod = lic.extraerCodigo(resto);
    if (!cod) return responder('No encontré el código de PC (formato XXXX-XXXX-XXXX).\n\n' + AYUDA_CLAVE);
    const primeraLinea = resto.split('\n')[0].replace(cod.raw, ' ');
    const nombre = lic.normalizarNombre(primeraLinea).replace(/^[\s,;:|\-–—]+|[\s,;:|\-–—]+$/g, '');
    if (!nombre) return responder('Falta el nombre del cliente (va en la primera línea).\n\n' + AYUDA_CLAVE);

    const previa = getLicencia(nombre, cod.codigo);
    let clave;
    if (previa) {
      clave = previa.clave;
      await responder(`Ya estaba registrada el ${fechaCorta(previa.fecha)} — te reenvío la misma clave.`);
    } else {
      clave = lic.generarClave(nombre, cod.codigo);
      insertLicencia({ cliente: nombre, codigo: cod.codigo, clave });
      console.log(`🔑 Clave optiMAX emitida: ${nombre} — ${cod.codigo}`);
    }
    await responder(clave);
    await responder(lic.mensajeCliente(nombre, cod.codigo, clave));
  } catch (err) {
    console.error('❌ Error en comando de clave:', err.message);
    await responder(`⚠️ No se generó la clave: ${err.message}`);
  }
}

// ── CLAVES optiTACH POR WHATSAPP ─────────────────────────────────────────
// /tach Nombre del cliente 7K3Q-WXPM-2HDA  → genera (o reenvía) la clave
// /tachs [texto]  → busca ventas por cliente o código (vacío = últimas 10)
const AYUDA_TACH = 'Uso:\n/tach Nombre del cliente 7K3Q-WXPM-2HDA\n/tachs juan (buscar ventas)\n/tachs (últimas 10)';

async function manejarComandoTach(texto) {
  const responder = async (t) => {
    try { await enviarMensaje(NOTIFICAR_A, t); }
    catch (err) { console.error('❌ Error respondiendo comando de tach:', err.message); }
  };
  try {
    const m = texto.match(/^\/(tachs?)(?:\s+([\s\S]*))?$/i);
    const cmd = m[1].toLowerCase();
    const resto = (m[2] || '').trim();

    if (cmd === 'tachs') {
      const filas = buscarLicenciasTach(resto, 10);
      if (!filas.length) return responder(resto ? `Sin ventas para «${resto}».` : 'Todavía no hay claves de optiTACH emitidas.');
      const total = contarLicenciasTach();
      const lineas = filas.map(f => `${fechaCorta(f.fecha)} · ${f.cliente} · ${f.codigo_tel}`);
      await responder(`🔑 Ventas optiTACH (${filas.length}${resto ? '' : ` de ${total}`}):\n` + lineas.join('\n'));
      if (filas.length === 1) await responder(filas[0].clave);
      else await responder('Para reenviar una clave: /tach Nombre CODIGO');
      return;
    }

    // /tach
    const cod = licT.extraerCodigo(resto);
    if (!cod) return responder('No encontré el código del teléfono (formato XXXX-XXXX-XXXX).\n\n' + AYUDA_TACH);
    const primeraLinea = resto.split('\n')[0].replace(cod.raw, ' ');
    const nombre = licT.normalizarNombre(primeraLinea).replace(/^[\s,;:|\-–—]+|[\s,;:|\-–—]+$/g, '');
    if (!nombre) return responder('Falta el nombre del cliente (va en la primera línea).\n\n' + AYUDA_TACH);

    const previa = getLicenciaTach(nombre, cod.codigo);
    let clave;
    if (previa) {
      clave = previa.clave;
      await responder(`Ya estaba registrada el ${fechaCorta(previa.fecha)} — te reenvío la misma clave.`);
    } else {
      clave = licT.generarClave(nombre, cod.codigo);
      insertLicenciaTach({ cliente: nombre, codigo: cod.codigo, clave });
      console.log(`🔑 Clave optiTACH emitida: ${nombre} — ${cod.codigo}`);
    }
    await responder(clave);
    await responder(licT.mensajeCliente(nombre, cod.codigo, clave));
  } catch (err) {
    console.error('❌ Error en comando de tach:', err.message);
    await responder(`⚠️ No se generó la clave: ${err.message}`);
  }
}

// ── optiMAX PARA EL CELULAR (PWA): CUENTAS POR NÚMERO DE WHATSAPP ────────
// /pwa Nombre del cliente 71234567  → habilita la PRO para ese número (después de verificar el pago)
// /pwas [texto]                     → busca cuentas por nombre o número (vacío = últimas 10), con sus equipos
// /pwabaja 71234567                 → saca la cuenta y sus equipos (dejan de andar la próxima vez que se conecten)
const AYUDA_PWA = 'Uso:\n/pwa Nombre del cliente 71234567\n/pwas juan (buscar)\n/pwas (últimas 10)\n/pwabaja 71234567';

// Número del bot (a donde la PWA manda el mensaje de activación): se le pregunta a Meta una vez; si falla, la
// variable PWA_WHATSAPP de Railway.
let numeroBotCache = null;
async function numeroBot() {
  if (numeroBotCache) return numeroBotCache;
  try {
    const r = await fetch(`https://graph.facebook.com/v18.0/${WA_PHONE_ID}?fields=display_phone_number`, {
      headers: { 'Authorization': `Bearer ${WA_TOKEN}` },
    });
    const d = await r.json();
    const n = String(d.display_phone_number || '').replace(/\D/g, '');
    if (n.length >= 10) return (numeroBotCache = n);
    console.error('❌ No se pudo leer el número del bot en Meta:', JSON.stringify(d));
  } catch (err) {
    console.error('❌ No se pudo leer el número del bot en Meta:', err.message);
  }
  const env = String(process.env.PWA_WHATSAPP || '').replace(/\D/g, '');
  return env.length >= 10 ? env : null;
}

const servicioPwa = licP.crearServicio(almacenPwa, { numeroBot, avisarOrden });

// Compra desde la app: aviso al dueño con los botones Confirmar / Rechazar. Ojo: Meta solo deja que el bot le
// escriba al dueño si el dueño le escribió al bot en las últimas 24 h (lo mismo que los avisos de leads); si no llega,
// /ordenes muestra las pendientes.
async function avisarOrden(o) {
  const r = await enviarBotones(NOTIFICAR_A, licP.avisoOrden(o), [
    { id: `pwa_ok:${o.id}`, title: '✓ Confirmar pago' },
    { id: `pwa_no:${o.id}`, title: 'Rechazar' },
  ]);
  console.log(`🔔 Aviso de orden ${licP.textoOrden(o.id)} enviado a ${NOTIFICAR_A} — id ${extractMetaMessageId(r)}`);
}

// Comprobante (foto o PDF) que mandó el cliente después de avisar el pago: se le reenvía al dueño. La imagen se baja de
// Meta y se vuelve a subir (el id de un archivo recibido no sirve para mandarlo). Si la orden sigue pendiente, va con
// los botones Confirmar / Rechazar; si no, con el texto.
async function reenviarComprobante(o, msg) {
  const media = msg.image || msg.document;
  const meta = await (await fetch(`https://graph.facebook.com/v18.0/${media.id}`, {
    headers: { 'Authorization': `Bearer ${WA_TOKEN}` }
  })).json();
  if (!meta.url) throw new Error('Meta no dio la dirección del archivo: ' + JSON.stringify(meta));
  const arch = await fetch(meta.url, { headers: { 'Authorization': `Bearer ${WA_TOKEN}` } });
  if (!arch.ok) throw new Error(`No se pudo bajar el archivo (${arch.status})`);
  const mime = media.mime_type || meta.mime_type || 'image/jpeg';
  const esImagen = msg.type === 'image';
  const nombre = msg.document?.filename || (esImagen ? 'comprobante.jpg' : 'comprobante.pdf');
  const fd = new FormData();
  fd.append('messaging_product', 'whatsapp');
  fd.append('type', mime);
  fd.append('file', new Blob([await arch.arrayBuffer()], { type: mime }), nombre);
  const sub = await (await fetch(`https://graph.facebook.com/v18.0/${WA_PHONE_ID}/media`, {
    method: 'POST', headers: { 'Authorization': `Bearer ${WA_TOKEN}` }, body: fd,
  })).json();
  if (!sub.id) throw new Error('No se pudo subir el comprobante: ' + JSON.stringify(sub));
  const t = licP.textoOrden(o.id);
  const texto = `📎 Comprobante de ${t} · ${o.nombre ? `${o.nombre} · ` : ''}${licP.numeroVisible(o.numero)} · ` +
    `${licP.METODOS_PAGO[o.metodo] || o.metodo}` + (o.estado === 'pendiente' ? '' : ` (orden ${o.estado})`);
  const archivo = esImagen ? { id: sub.id } : { id: sub.id, filename: nombre };
  if (o.estado === 'pendiente') {
    try {
      return await enviarInteractivo(NOTIFICAR_A, {
        type: 'button',
        header: { type: esImagen ? 'image' : 'document', [esImagen ? 'image' : 'document']: archivo },
        body: { text: texto },
        action: { buttons: [
          { type: 'reply', reply: { id: `pwa_ok:${o.id}`, title: '✓ Confirmar pago' } },
          { type: 'reply', reply: { id: `pwa_no:${o.id}`, title: 'Rechazar' } },
        ] },
      });
    } catch (err) {
      console.error('❌ Comprobante con botones no salió; va solo:', err.message);
    }
  }
  return enviarArchivo(NOTIFICAR_A, esImagen ? 'image' : 'document', { ...archivo, caption: `${texto}\n/ok ${o.id} · /no ${o.id}` });
}

// /ok 1048 · /no 1048 · /ordenes (y los botones del aviso) — solo desde el número del dueño
async function manejarComandoOrden(texto) {
  const responder = async (t) => {
    try { await enviarMensaje(NOTIFICAR_A, t); }
    catch (err) { console.error('❌ Error respondiendo comando de órdenes:', err.message); }
  };
  try {
    const m = texto.match(/^\/(ok|no|ordenes|órdenes)\b\s*([\s\S]*)$/i);
    const cmd = m[1].toLowerCase();
    if (cmd === 'ordenes' || cmd === 'órdenes') {
      const filas = almacenPwa.ordenesPendientes(10);
      if (!filas.length) return responder('No hay órdenes pendientes.');
      return responder('🧾 Órdenes pendientes:\n' + filas.map(o =>
        `${licP.textoOrden(o.id)} · ${fechaCorta(o.avisada || o.creada)} · ${licP.METODOS_PAGO[o.metodo] || o.metodo} · ` +
        `${o.nombre ? `${o.nombre} · ` : ''}${licP.numeroVisible(o.numero)}${o.comprobantes ? ` · 📎 ${o.comprobantes}` : ''}`
      ).join('\n') + '\n\nConfirmar: /ok NÚMERO · Rechazar: /no NÚMERO');
    }
    const id = licP.idOrden(m[2]);
    if (!id) return responder(`Falta el número de orden: /${cmd} 1048`);
    const r = cmd === 'ok' ? servicioPwa.aprobar(id) : servicioPwa.rechazar(id);
    await responder(r.texto);
    if (r.numero && r.cliente) {                       // el cliente le escribió al bot al avisar el pago: se le puede contestar
      try {
        const res = await enviarMensaje(r.numero, r.cliente);
        saveOutgoing({ waId: r.numero, text: r.cliente, metaMessageId: extractMetaMessageId(res), status: 'sent' });
      } catch (err) {
        console.error(`❌ No se pudo avisar al cliente ${r.numero} de la orden ${id}:`, err.message);
      }
    }
  } catch (err) {
    console.error('❌ Error en comando de órdenes:', err.message);
    await responder(`⚠️ No se hizo: ${err.message}`);
  }
}

async function manejarComandoPwa(texto) {
  const responder = async (t) => {
    try { await enviarMensaje(NOTIFICAR_A, t); }
    catch (err) { console.error('❌ Error respondiendo comando de pwa:', err.message); }
  };
  try {
    const m = texto.match(/^\/(pwa(?:s|baja)?)(?:\s+([\s\S]*))?$/i);
    const cmd = m[1].toLowerCase();
    const resto = (m[2] || '').trim();
    const equiposTxt = (numero) => {
      const eq = almacenPwa.equipos(numero);
      return eq.length ? eq.map(e => `${e.codigo} (${fechaCorta(e.alta)})`).join(', ') : 'sin equipos';
    };

    if (cmd === 'pwas') {
      const filas = almacenPwa.buscarCuentas(resto, 10);
      if (!filas.length) return responder(resto ? `Sin cuentas para «${resto}».` : 'Todavía no hay cuentas de optiMAX celular.');
      const total = almacenPwa.contarCuentas();
      const lineas = filas.map(f => `${fechaCorta(f.fecha)} · ${f.nombre} · ${licP.numeroVisible(f.numero)} · ${equiposTxt(f.numero)}`);
      return responder(`🔑 Cuentas optiMAX celular (${filas.length}${resto ? '' : ` de ${total}`}):\n` + lineas.join('\n'));
    }

    const num = licP.extraerNumero(resto);
    if (!num) return responder('No encontré el número de WhatsApp del cliente.\n\n' + AYUDA_PWA);

    if (cmd === 'pwabaja') {
      const c = almacenPwa.cuenta(num.numero);
      if (!c) return responder(`${licP.numeroVisible(num.numero)} no tiene cuenta.`);
      almacenPwa.quitarCuenta(num.numero);
      console.log(`🗑️ PWA: cuenta dada de baja ${c.nombre} (${num.numero})`);
      return responder(`Cuenta dada de baja: ${c.nombre} · ${licP.numeroVisible(num.numero)}. Sus equipos vuelven a la DEMO la próxima vez que abran optiMAX con internet.`);
    }

    // /pwa Nombre NÚMERO
    const nombre = licP.normalizarNombre(resto.split('\n')[0].replace(num.raw, ' ')).replace(/^[\s,;:|\-–—]+|[\s,;:|\-–—]+$/g, '');
    if (!nombre) return responder('Falta el nombre del cliente.\n\n' + AYUDA_PWA);
    const previa = almacenPwa.cuenta(num.numero);
    almacenPwa.guardarCuenta(num.numero, nombre);
    console.log(`🔑 PWA: cuenta ${previa ? 'actualizada' : 'nueva'} ${nombre} (${num.numero})`);
    await responder(previa
      ? `Ya estaba habilitado desde el ${fechaCorta(previa.fecha)} (${equiposTxt(num.numero)}). Nombre: ${nombre}.`
      : `✓ Habilitado: ${nombre} · ${licP.numeroVisible(num.numero)}. Reenviale esto al cliente:`);
    await responder(licP.mensajeCliente(nombre, num.numero));
  } catch (err) {
    console.error('❌ Error en comando de pwa:', err.message);
    await responder(`⚠️ No se hizo: ${err.message}`);
  }
}

// Rutas de la PWA (CORS abierto: la PWA está en otro dominio).
// Precios que muestran la app y la página (una sola fuente: variables de Railway, ver licencias_pwa.precios)
app.options('/pwa/precios', (req, res) => res.set({ 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS' }).status(204).end());
app.get('/pwa/precios', (req, res) => res.set({ 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' }).json(licP.precios()));
for (const [ruta, h] of [['/pwa/ingreso', servicioPwa.ingreso], ['/pwa/ingreso/estado', servicioPwa.estado], ['/pwa/equipo', servicioPwa.equipo],
  ['/pwa/compra', servicioPwa.compra], ['/pwa/compra/estado', servicioPwa.compraEstado]]) {
  app.options(ruta, h);
  app.post(ruta, h);
}

// ── ENVIAR TEXTO ──────────────────────────────────────────────────────────
async function enviarMensaje(para, texto) {
  const res = await fetch(`https://graph.facebook.com/v18.0/${WA_PHONE_ID}/messages`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${WA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: para, type: 'text', text: { body: texto } })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(data));
  return data;
}

// Texto con hasta 3 botones de respuesta (títulos de hasta 20 caracteres). botones: [{id, title}]
async function enviarBotones(para, texto, botones) {
  return enviarInteractivo(para, { type: 'button', body: { text: texto }, action: { buttons: botones.map(b => ({ type: 'reply', reply: b })) } });
}

async function enviarInteractivo(para, interactive) {
  const res = await fetch(`https://graph.facebook.com/v18.0/${WA_PHONE_ID}/messages`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${WA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: para, type: 'interactive', interactive })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(data));
  return data;
}

// Imagen o documento ya subido a Meta: tipo 'image' | 'document', archivo {id, caption?, filename?}
async function enviarArchivo(para, tipo, archivo) {
  const res = await fetch(`https://graph.facebook.com/v18.0/${WA_PHONE_ID}/messages`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${WA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: para, type: tipo, [tipo]: archivo })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(data));
  return data;
}

async function enviarUbicacion(para) {
  const res = await fetch(`https://graph.facebook.com/v18.0/${WA_PHONE_ID}/messages`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${WA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp', to: para, type: 'location',
      location: { latitude: -17.748285, longitude: -63.133169, name: 'Servicio Industrial Cruceño - SIC', address: 'sexto anillo, parque industrial, Santa Cruz de la Sierra, Bolivia' }
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(data));
  return data;
}

async function enviarImagen(para, url) {
  const res = await fetch(`https://graph.facebook.com/v18.0/${WA_PHONE_ID}/messages`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${WA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to: para, type: 'image', image: { link: url } })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(data));
  return data;
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Servidor activo en puerto ${PORT}`));
