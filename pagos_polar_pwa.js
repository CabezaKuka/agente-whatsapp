'use strict';
// ── optiMAX Taller (PWA): cobro con tarjeta / Google Pay por Polar ──────────────────────────────────────────────
// Módulo APARTE de pagos_polar.js (optiMAX PC y SignForge): no lo toca ni lo importa. Comparte la organización de
// Polar, pero tiene su propio endpoint de webhook (con su propio secreto), su propio producto y su propia tabla.
//
// Flujo:
//   1. La PWA pide POST /pwa/polar/checkout {codigo} → crea una orden en pwa_ordenes (metodo «polar», la misma tabla
//      que las compras por QR / Binance) y un checkout en Polar con metadata {pwa_orden: id}. Devuelve la URL.
//   2. El comprador paga en Polar. Polar avisa a POST /pwa/polar/webhook (order.paid). El bot confirma el checkout
//      contra la API de Polar, comprueba producto, moneda e importes, crea la cuenta del comprador (identificador =
//      su email, «email:…») y anota el equipo. La orden queda «aprobada», sin que nadie la apruebe a mano.
//   3. La PWA consulta POST /pwa/polar/estado {token}: reconcilia con Polar si el webhook no llegó y responde lo mismo
//      que /pwa/compra/estado (con la clave del equipo cuando está aprobada).
//   4. order.refunded (reembolso total) → se da de baja la cuenta (o solo el equipo si el mismo email tiene otra
//      compra vigente). La PWA vuelve a la DEMO la próxima vez que abre con internet.
//
// Interruptor: POLAR_PWA_ENABLED=true. Apagado, /pwa/polar/disponible responde false y checkout se rechaza; el
// webhook sigue recibiendo para terminar las órdenes ya iniciadas. Ver POLAR_PWA.md.
const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const licP = require('./licencias_pwa');

const ENTORNO = 'production';
const API = 'https://api.polar.sh/v1';
const VERSION_API = '2026-10';
const METODO = 'polar';
const CLAVE_METADATA = 'pwa_orden';
const URL_APP = 'https://app.optimax.lat/';
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const EMAIL = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]+$/;
const iguales = (a, b) => a.length === b.length && timingSafeEqual(a, b);

class FalloPolarPwa extends Error {
  constructor(codigo, estado = 400) {
    super(codigo);
    this.estado = estado;
  }
}

function migrarPolarPwa(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS polar_pwa_ordenes (' +
    'orden_id INTEGER PRIMARY KEY, polar_product_id TEXT NOT NULL, importe_esperado INTEGER NOT NULL, ' +
    'moneda TEXT NOT NULL, polar_checkout_id TEXT UNIQUE, polar_order_id TEXT UNIQUE, polar_price_id TEXT, ' +
    'checkout_url TEXT, vence TEXT, email TEXT, identificador TEXT, importe_pagado INTEGER, ' +
    'estado TEXT NOT NULL, error TEXT, consultada TEXT, creada TEXT NOT NULL, pagada TEXT, actualizado TEXT NOT NULL)'
  );
}

function tokenOrden() {
  const b = randomBytes(12);
  let t = '';
  for (let i = 0; i < 12; i++) t += B32[b[i] % 32];
  return `${t.slice(0, 4)}-${t.slice(4, 8)}-${t.slice(8)}`;
}

function recortar(texto, maxBytes) {
  let salida = '';
  for (const c of String(texto)) {
    if (Buffer.byteLength(salida + c) > maxBytes) break;
    salida += c;
  }
  return salida;
}

function urlCheckout(url) {
  try {
    const u = new URL(url);
    return ['https://polar.sh', 'https://buy.polar.sh'].includes(u.origin) && !u.username && !u.password &&
      /^\/checkout\/[A-Za-z0-9_-]+\/?$/.test(u.pathname) ? u.href : null;
  } catch {
    return null;
  }
}

function urlHttps(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}

// Misma verificación Standard Webhooks que pagos_polar.js (copiada para no tocar ese archivo).
function verificarFirma(raw, headers, secret, ahora) {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const firmas = headers['webhook-signature'];
  if (!secret || !Buffer.isBuffer(raw) || !id || !/^\d{1,12}$/.test(timestamp || '') ||
      Math.abs(ahora / 1000 - Number(timestamp)) > 300 || typeof firmas !== 'string') return false;
  const llaves = [Buffer.from(secret)];
  if (secret.startsWith('whsec_')) llaves.push(Buffer.from(secret.slice(6), 'base64'));
  const esperadas = llaves.filter(llave => llave.length).map(llave =>
    createHmac('sha256', llave).update(id + '.' + timestamp + '.').update(raw).digest());
  return firmas.split(/\s+/).some(firma => {
    const [version, digest] = firma.split(',');
    if (version !== 'v1' || !/^[A-Za-z0-9+/]{43}=$/.test(digest || '')) return false;
    const recibida = Buffer.from(digest, 'base64');
    return esperadas.some(esperada => iguales(esperada, recibida));
  });
}

/**
 * almacen: el mismo objeto que usa licencias_pwa (db.almacenPwa en producción, almacenMemoria() en las pruebas).
 * avisar(texto): opcional, aviso al dueño por WhatsApp (ventas y reembolsos); sus errores no afectan al cobro.
 */
function crearServicioPolarPwa({ db, almacen, env = process.env, fetchPolar = fetch, ahora = Date.now,
  registrar = console.warn, avisar, licenciasListas }) {
  const conectado = env.POLAR_ENVIRONMENT === ENTORNO && Boolean(env.POLAR_ACCESS_TOKEN && env.POLAR_PWA_WEBHOOK_SECRET);
  const productoId = env.POLAR_PWA_PRODUCT_ID;
  const precio = Number(env.POLAR_PWA_PRICE_MINOR);
  const moneda = env.POLAR_PWA_CURRENCY;
  const configurado = conectado && UUID.test(productoId || '') && /^\d+$/.test(env.POLAR_PWA_PRICE_MINOR || '') &&
    Number.isSafeInteger(precio) && precio > 0 && /^[a-z]{3}$/.test(moneda || '');
  const habilitado = env.POLAR_PWA_ENABLED === 'true';
  const permiteCodigos = env.POLAR_PWA_ALLOW_CODES === 'true';
  const exito = urlHttps(env.POLAR_PWA_SUCCESS_URL) || URL_APP + '?pago=ok';
  const secret = env.POLAR_PWA_WEBHOOK_SECRET;
  const textoPrecio = configurado ?
    `${precio % 100 === 0 ? precio / 100 : (precio / 100).toFixed(2)} ${moneda.toUpperCase()}` : null;

  const fecha = () => new Date(ahora()).toISOString();
  let tablaLista = false;
  const tabla = () => {
    if (!tablaLista) { migrarPolarPwa(db); tablaLista = true; }
  };
  const fila = id => db.prepare('SELECT * FROM polar_pwa_ordenes WHERE orden_id=?').get(id);
  const consultas = new Map();

  const licenciasOk = licenciasListas || (() => {
    try { licP.llavePublica(); return Boolean((process.env.OPTIMAX_PWA_PAQUETE_KEY || '').trim()); } catch { return false; }
  });
  const disponibleAhora = () => habilitado && configurado && licenciasOk();

  function disponible() {
    const si = disponibleAhora();
    return si ? { disponible: true, precio: textoPrecio } : { disponible: false };
  }

  async function api(path, body) {
    let respuesta;
    try {
      respuesta = await fetchPolar(API + path, {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(4000),
        headers: {
          Authorization: 'Bearer ' + env.POLAR_ACCESS_TOKEN,
          'Content-Type': 'application/json',
          'Polar-Version': VERSION_API,
        },
        body: body && JSON.stringify(body),
      });
    } catch {
      throw new FalloPolarPwa('polar_inaccesible', 503);
    }
    if (!respuesta.ok) {
      const rechazo = [400, 401, 403, 404, 422, 429].includes(respuesta.status);
      throw new FalloPolarPwa(rechazo ? 'polar_rechazo_solicitud' : 'polar_inaccesible', 503);
    }
    try {
      return await respuesta.json();
    } catch {
      throw new FalloPolarPwa('polar_respuesta_invalida', 503);
    }
  }

  // ── checks contra lo que el bot espera (no se confía en el aviso: se mira la sesión en la API de Polar) ──
  function coincideDescuento(sesion) {
    if (sesion.allow_discount_codes !== permiteCodigos) return false;
    const importe = sesion.discount_amount ?? 0;
    if (!Number.isSafeInteger(importe) || importe < 0 || importe > precio) return false;
    return sesion.discount_id == null ? importe === 0 : UUID.test(sesion.discount_id);
  }

  function coincideCheckout(f, sesion) {
    return UUID.test(sesion?.id || '') &&
      (!f.polar_checkout_id || f.polar_checkout_id === sesion.id) &&
      UUID.test(sesion.organization_id || '') && sesion.metadata?.[CLAVE_METADATA] === String(f.orden_id) &&
      sesion.product_id === f.polar_product_id &&
      UUID.test(sesion.product_price_id || '') &&
      (!f.polar_price_id || f.polar_price_id === sesion.product_price_id) &&
      sesion.product?.is_recurring === false &&
      sesion.currency === f.moneda && sesion.amount === f.importe_esperado &&
      coincideDescuento(sesion);
  }

  function coincidePago(f, pago, sesion) {
    if (!coincideCheckout(f, sesion) || !UUID.test(pago.id || '') ||
        pago.metadata?.[CLAVE_METADATA] !== String(f.orden_id) ||
        pago.checkout_id !== sesion.id || pago.product_id !== f.polar_product_id ||
        pago.currency !== f.moneda || pago.subscription_id != null ||
        pago.customer?.organization_id !== sesion.organization_id ||
        (pago.discount_id ?? null) !== (sesion.discount_id ?? null) ||
        !Array.isArray(pago.items) || pago.items.length !== 1 ||
        pago.items[0].product_price_id !== sesion.product_price_id) return false;
    const { subtotal_amount: subtotal, discount_amount: descuentoFactura, net_amount: neto,
      tax_amount: impuesto, total_amount: total } = pago;
    if (![subtotal, descuentoFactura, neto, impuesto, total].every(v => Number.isSafeInteger(v) && v >= 0) ||
        neto + impuesto !== total || subtotal !== f.importe_esperado ||
        descuentoFactura !== (sesion.discount_amount ?? 0) || sesion.total_amount !== total ||
        sesion.net_amount !== neto || (sesion.tax_amount ?? 0) !== impuesto) return false;
    const precioDescontado = f.importe_esperado - descuentoFactura;
    return sesion.tax_behavior === 'inclusive' ? total === precioDescontado : neto === precioDescontado;
  }

  function guardarSesion(f, sesion) {
    const url = urlCheckout(sesion?.url);
    if (!coincideCheckout(f, sesion) || !url || !Number.isFinite(Date.parse(sesion.expires_at))) return false;
    db.prepare("UPDATE polar_pwa_ordenes SET polar_checkout_id=?, polar_price_id=?, checkout_url=?, vence=?, " +
      "estado='esperando_pago', error=NULL, actualizado=? WHERE orden_id=? AND estado='creando'")
      .run(sesion.id, sesion.product_price_id, url, sesion.expires_at, fecha(), f.orden_id);
    return true;
  }

  function respuestaCheckout(orden, f) {
    return { orden: licP.textoOrden(orden.id), token: orden.token, checkout_url: f.checkout_url, vence: f.vence };
  }

  async function checkout(datos) {
    tabla();
    if (!disponibleAhora()) throw new FalloPolarPwa('tarjeta_no_disponible', 403);
    let codigo;
    try {
      codigo = licP.normalizarCodigo(datos?.codigo);
    } catch {
      throw new FalloPolarPwa('codigo_invalido');
    }
    // Si este equipo ya tiene un checkout abierto con tiempo, el mismo (no se duplican órdenes si toca dos veces).
    const previa = almacen.ordenEsperando(codigo, METODO);
    const fp = previa && fila(previa.id);
    if (fp && fp.estado === 'esperando_pago' && Date.parse(fp.vence) > ahora() + 60000) return respuestaCheckout(previa, fp);

    let token;
    do token = tokenOrden(); while (almacen.ordenPorToken(token));
    const orden = almacen.crearOrden({ token, codigo, metodo: METODO });
    db.prepare("INSERT INTO polar_pwa_ordenes (orden_id, polar_product_id, importe_esperado, moneda, estado, creada, " +
      "actualizado) VALUES (?,?,?,?, 'creando', ?, ?)").run(orden.id, productoId, precio, moneda, fecha(), fecha());
    try {
      const sesion = await api('/checkouts/', {
        products: [productoId],
        currency: moneda,
        allow_discount_codes: permiteCodigos,
        allow_trial: false,
        metadata: { [CLAVE_METADATA]: String(orden.id) },
        success_url: exito,
      });
      if (!guardarSesion(fila(orden.id), sesion)) throw new FalloPolarPwa('polar_precio_o_checkout_invalido', 503);
    } catch (error) {
      const motivo = error instanceof FalloPolarPwa ? error.message : 'polar_error_interno';
      // Nadie recibió la URL: esa orden no se puede pagar, se cierra para que no quede «esperando».
      db.prepare("UPDATE polar_pwa_ordenes SET estado='error', error=?, actualizado=? WHERE orden_id=? AND estado='creando'")
        .run(motivo, fecha(), orden.id);
      almacen.resolverOrden(orden.id, 'rechazada');
      registrar('[PolarPWA] ' + motivo);
      throw error instanceof FalloPolarPwa ? error : new FalloPolarPwa('polar_error_interno', 503);
    }
    console.log(`🧾 PWA: orden ${licP.textoOrden(orden.id)} creada · tarjeta (Polar) · equipo ${codigo}`);
    return respuestaCheckout(orden, fila(orden.id));
  }

  // ── cuentas: el identificador de la cuenta es el email del comprador («email:…»), no un número de WhatsApp ──
  const identificadorDe = pago => {
    const email = String(pago.customer?.email || '').trim().toLowerCase();
    if (EMAIL.test(email) && email.length <= 254) return { identificador: 'email:' + email, email };
    if (UUID.test(pago.customer?.id || '')) return { identificador: 'polar:' + pago.customer.id, email: null };
    throw new FalloPolarPwa('cliente_sin_identificador', 503);
  };

  // Igual que activarEquipo de licencias_pwa: el equipo pasa a esta cuenta; con más de TOPE_EQUIPOS sale el más viejo.
  function activarEquipo(identificador, codigo) {
    const otra = almacen.cuentaDeEquipo(codigo);
    if (otra && otra !== identificador) almacen.quitarEquipo(otra, codigo);
    almacen.agregarEquipo(identificador, codigo);
    let lista = almacen.equipos(identificador);
    while (lista.length > licP.TOPE_EQUIPOS) {
      almacen.quitarEquipo(identificador, lista[0].codigo);
      lista = almacen.equipos(identificador);
    }
  }

  const avisarSeguro = texto => {
    if (!avisar) return;
    Promise.resolve().then(() => avisar(texto)).catch(() => registrar('[PolarPWA] aviso_no_enviado'));
  };

  function ordenDeEvento(datos) {
    const id = datos?.metadata?.[CLAVE_METADATA];
    if (typeof id !== 'string' || !/^\d{1,9}$/.test(id)) return null;
    return fila(Number(id)) || null;
  }

  async function procesarPago(pago, sesionConfirmada = null) {
    let f = ordenDeEvento(pago);
    if (!f || pago.product_id !== f.polar_product_id || !UUID.test(pago.checkout_id || '') ||
        (f.polar_order_id && f.polar_order_id !== pago.id) ||
        pago.paid !== true || pago.status !== 'paid' || ['pagada', 'reembolsada'].includes(f.estado)) return;

    const sesion = sesionConfirmada || await api('/checkouts/' + pago.checkout_id);
    if (!coincidePago(f, pago, sesion)) {
      registrar('[PolarPWA] pago_no_coincide');
      return;
    }
    const { identificador, email } = identificadorDe(pago);
    const nombre = recortar(String(pago.customer?.name || '').trim() || email || 'Cliente', 80);

    let vendida = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      f = fila(f.orden_id);
      const otra = db.prepare('SELECT orden_id FROM polar_pwa_ordenes WHERE polar_order_id=?').get(pago.id);
      if ((!otra || otra.orden_id === f.orden_id) && !['pagada', 'reembolsada'].includes(f.estado) &&
          coincidePago(f, pago, sesion)) {
        const orden = almacen.orden(f.orden_id);
        if (!orden) throw new FalloPolarPwa('orden_no_encontrada', 503);
        if (!almacen.cuenta(identificador)) almacen.guardarCuenta(identificador, nombre);
        activarEquipo(identificador, orden.codigo);
        almacen.avisarPago(f.orden_id, identificador, nombre);
        almacen.resolverOrden(f.orden_id, 'aprobada');
        db.prepare("UPDATE polar_pwa_ordenes SET estado='pagada', polar_order_id=?, polar_checkout_id=?, polar_price_id=?, " +
          'email=?, identificador=?, importe_pagado=?, pagada=?, actualizado=?, error=NULL WHERE orden_id=?')
          .run(pago.id, sesion.id, sesion.product_price_id, email, identificador, pago.total_amount, fecha(), fecha(), f.orden_id);
        vendida = true;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (vendida) {
      console.log(`✅ PWA: orden ${licP.textoOrden(f.orden_id)} pagada con tarjeta (Polar) · ${identificador}`);
      avisarSeguro(`Venta optiMAX Taller (tarjeta) · orden ${licP.textoOrden(f.orden_id)} · ${email || identificador} · ` +
        `${pago.total_amount / 100} ${String(pago.currency).toUpperCase()}`);
    }
  }

  async function procesarReembolso(pago, sesionConfirmada = null) {
    let f = ordenDeEvento(pago);
    if (!f || pago.product_id !== f.polar_product_id || !UUID.test(pago.checkout_id || '')) return;
    if (pago.status === 'partially_refunded') {
      registrar('[PolarPWA] reembolso_parcial_ignorado orden ' + f.orden_id);
      return;
    }
    if (pago.status !== 'refunded' || f.estado !== 'pagada' || f.polar_order_id !== pago.id) return;
    const sesion = sesionConfirmada || await api('/checkouts/' + pago.checkout_id);
    if (!coincidePago(f, pago, sesion)) {
      registrar('[PolarPWA] reembolso_no_coincide');
      return;
    }
    let anulada = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      f = fila(f.orden_id);
      if (f.estado === 'pagada') {
        const orden = almacen.orden(f.orden_id);
        const vigentes = db.prepare("SELECT COUNT(*) AS n FROM polar_pwa_ordenes WHERE estado='pagada' AND identificador=? " +
          'AND orden_id<>?').get(f.identificador, f.orden_id).n;
        if (vigentes === 0) almacen.quitarCuenta(f.identificador);
        else if (orden) almacen.quitarEquipo(f.identificador, orden.codigo);   // otra compra del mismo email sigue vigente
        db.prepare("UPDATE polar_pwa_ordenes SET estado='reembolsada', actualizado=? WHERE orden_id=?").run(fecha(), f.orden_id);
        anulada = true;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (anulada) {
      console.log(`↩️ PWA: orden ${licP.textoOrden(f.orden_id)} reembolsada: licencia dada de baja`);
      avisarSeguro(`Reembolso optiMAX Taller (tarjeta) · orden ${licP.textoOrden(f.orden_id)} · ${f.email || f.identificador}: ` +
        'la licencia quedó dada de baja.');
    }
  }

  // Si el aviso no llegó, se le pregunta a Polar por el checkout y sus órdenes (como pagos_polar.js).
  async function reconciliar(f) {
    const sesion = await api('/checkouts/' + f.polar_checkout_id);
    if (!coincideCheckout(f, sesion)) throw new FalloPolarPwa('polar_respuesta_invalida', 503);
    if (sesion.status === 'open') return;
    const lista = await api('/orders/?checkout_id=' + sesion.id + '&limit=10');
    if (!Array.isArray(lista.items) || Number(lista.pagination?.max_page ?? 1) > 1) {
      throw new FalloPolarPwa('polar_respuesta_invalida', 503);
    }
    for (const pago of lista.items) {
      if (pago.checkout_id !== sesion.id) throw new FalloPolarPwa('polar_respuesta_invalida', 503);
      if (['refunded', 'partially_refunded'].includes(pago.status)) await procesarReembolso(pago, sesion);
      else if (pago.status === 'paid') await procesarPago(pago, sesion);
    }
    const terminal = { expired: 'vencida', failed: 'cancelada' }[sesion.status];
    if (terminal && lista.items.every(pago => pago.status === 'void')) {
      db.prepare("UPDATE polar_pwa_ordenes SET estado=?, actualizado=? WHERE orden_id=? AND estado='esperando_pago'")
        .run(terminal, fecha(), f.orden_id);
      if (fila(f.orden_id).estado === terminal) almacen.resolverOrden(f.orden_id, 'rechazada');
    }
  }

  /** Antes de responder el estado de una orden por tarjeta: si sigue esperando pago, la reconcilia con Polar (a lo
   *  sumo cada 30 s por orden). Los errores de Polar no rompen la consulta: la PWA vuelve a preguntar. */
  async function reconciliarPorToken(token) {
    tabla();
    const orden = almacen.ordenPorToken(String(token || '').toUpperCase());
    if (!orden || orden.metodo !== METODO) return;
    const f = fila(orden.id);
    if (!f || f.estado !== 'esperando_pago' || !f.polar_checkout_id) return;
    const ultima = Date.parse(f.consultada || f.creada);
    let pendiente = consultas.get(orden.id);
    if (!pendiente && ahora() - ultima >= 30000) {
      db.prepare('UPDATE polar_pwa_ordenes SET consultada=? WHERE orden_id=?').run(fecha(), orden.id);
      pendiente = reconciliar(f).catch(error => registrar('[PolarPWA] reconciliar: ' + error.message))
        .finally(() => consultas.delete(orden.id));
      consultas.set(orden.id, pendiente);
    }
    if (pendiente) await pendiente;
  }

  async function webhook(raw, headers) {
    if (!configurado) throw new FalloPolarPwa('polar_no_configurado', 503);
    if (!verificarFirma(raw, headers, secret, ahora())) throw new FalloPolarPwa('firma_invalida', 401);
    tabla();
    let evento;
    try {
      evento = JSON.parse(raw);
    } catch {
      throw new FalloPolarPwa('evento_invalido');
    }
    const data = evento?.data;
    // Los eventos de otros productos de la organización (optiMAX PC, SignForge) llegan acá también: no tienen
    // pwa_orden en la metadata y se ignoran sin tocar nada.
    if (evento?.type === 'order.paid') await procesarPago(data);
    else if (evento?.type === 'order.refunded') await procesarReembolso(data);
    return { recibido: true };
  }

  return { disponible, checkout, webhook, reconciliarPorToken };
}

/**
 * Monta /pwa/polar/*. Va ANTES de bodyParser.json() en index.js (el webhook necesita el cuerpo original).
 * compraEstado: () => handler de /pwa/compra/estado (se resuelve al usarlo; servicioPwa se crea más abajo en index.js).
 */
function instalarPolarPwa(app, express, servicio, compraEstado) {
  const router = express.Router();
  const tasas = new Map();
  let ultimoMinuto;
  const limite = (grupo, maximo) => (req, res, next) => {
    const minuto = Math.floor(Date.now() / 60000);
    if (ultimoMinuto !== minuto) {
      tasas.clear();
      ultimoMinuto = minuto;
    }
    const cadena = req.get('x-forwarded-for');
    const ip = process.env.RAILWAY_ENVIRONMENT_ID && cadena ? cadena.split(',').at(-1).trim() : req.ip;
    const clave = grupo + ':' + ip;
    const marca = tasas.get(clave) || { total: 0 };
    const global = tasas.get(grupo) || { total: 0 };
    tasas.set(grupo, global);
    if (++global.total > maximo * 20 || ++marca.total > maximo || tasas.size >= 10000) {
      res.set('Retry-After', '60').status(429).json({ error: 'demasiadas_solicitudes' });
      return;
    }
    tasas.set(clave, marca);
    next();
  };
  const manejar = fun => async (req, res) => {
    try {
      res.json(await fun(req));
    } catch (error) {
      if (!(error instanceof FalloPolarPwa)) console.warn('[PolarPWA] error_interno');
      res.status(error instanceof FalloPolarPwa ? error.estado : 503)
        .json({ error: error instanceof FalloPolarPwa ? error.message : 'error_interno' });
    }
  };

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.post('/webhook', express.raw({ type: 'application/json', limit: '256kb', inflate: false }),
    manejar(req => servicio.webhook(req.body, req.headers)));
  // El resto lo llama la PWA desde otro dominio: CORS abierto (como /pwa/*).
  router.use((req, res, next) => {
    res.set({
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    if (req.method === 'OPTIONS') return res.status(204).end();
    return next();
  });
  router.use(express.json({ limit: '4kb', inflate: false }));
  router.get('/disponible', limite('disponible', 120), manejar(() => servicio.disponible()));
  router.post('/checkout', limite('checkout', 10), manejar(req => servicio.checkout(req.body)));
  router.post('/estado', limite('estado', 600), async (req, res) => {
    try {
      await servicio.reconciliarPorToken(req.body?.token);
    } catch {
      console.warn('[PolarPWA] reconciliar_error');
    }
    return compraEstado()(req, res);
  });
  router.use((error, req, res, next) => {
    res.status(error.status >= 400 && error.status < 500 ? error.status : 503).json({ error: 'solicitud_invalida' });
  });
  app.use('/pwa/polar', router);
}

module.exports = { crearServicioPolarPwa, instalarPolarPwa, migrarPolarPwa, verificarFirma };
