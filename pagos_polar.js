
'use strict';
const { createHash, createHmac, randomUUID, randomBytes, timingSafeEqual } = require('node:crypto');
const lic = require('./licencias');
const { crearFirmador } = require('./licencias_signforge');
const { crearCorreosPolar, migrarCorreosPolar } = require('./correos_polar');

const ENTORNO = 'production';
const PRODUCTO = 'optimax_pc';
const SIGNFORGE = 'signforge_pro';
const METADATA_ORDEN = { [PRODUCTO]: 'optimax_orden', [SIGNFORGE]: 'signforge_orden' };
const PRECIO = 4900;
const MONEDA = 'usd';
const API = 'https://api.polar.sh/v1';
const VERSION_API = '2026-10';
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const TERMINALES = new Set(['cancelada', 'vencida', 'error', 'reembolsada']);
const hash = value => createHash('sha256').update(value).digest();
const iguales = (a, b) => a.length === b.length && timingSafeEqual(a, b);

function migrarPolar(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS polar_ordenes (' +
    'id TEXT PRIMARY KEY, solicitud_hash BLOB UNIQUE NOT NULL, token_hash BLOB NOT NULL, ' +
    'producto TEXT NOT NULL, cliente TEXT NOT NULL, codigo_dispositivo TEXT NOT NULL, email TEXT, ' +
    'entorno TEXT NOT NULL, polar_product_id TEXT NOT NULL, polar_checkout_id TEXT, polar_order_id TEXT, ' +
    'polar_price_id TEXT, polar_discount_id TEXT, descuento_esperado INTEGER NOT NULL DEFAULT 0, ' +
    'importe_esperado INTEGER NOT NULL, moneda TEXT NOT NULL, importe_pagado INTEGER, ' +
    'permite_cupon INTEGER NOT NULL DEFAULT 0, ' +
    'estado TEXT NOT NULL, licencia_id INTEGER UNIQUE REFERENCES licencias(id), ' +
    'checkout_url TEXT, vence TEXT, consultada TEXT, creada TEXT NOT NULL, pagada TEXT, activada TEXT, actualizado TEXT NOT NULL, ' +
    'error TEXT, reembolso TEXT, UNIQUE (entorno, polar_checkout_id), UNIQUE (entorno, polar_order_id))'
  );
  const columnas = db.prepare('PRAGMA table_info(polar_ordenes)').all();
  if (!columnas.some(c => c.name === 'permite_cupon')) {
    db.exec('ALTER TABLE polar_ordenes ADD COLUMN permite_cupon INTEGER NOT NULL DEFAULT 0');
  }
  db.exec('CREATE TABLE IF NOT EXISTS polar_signforge_licencias (' +
    'orden_id TEXT PRIMARY KEY REFERENCES polar_ordenes(id), clave TEXT NOT NULL)');
  migrarCorreosPolar(db);
}

function emitida(orden) {
  return Boolean(orden.producto === SIGNFORGE ? orden.pagada : orden.licencia_id);
}

class FalloPolar extends Error {
  constructor(codigo, estado = 400) {
    super(codigo);
    this.estado = estado;
  }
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

function verificarFirma(raw, headers, secret, ahora) {
  const id = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const firmas = headers['webhook-signature'];
  if (!Buffer.isBuffer(raw) || !id || !/^\d{1,12}$/.test(timestamp || '') ||
      Math.abs(ahora / 1000 - Number(timestamp)) > 300 || typeof firmas !== 'string') return false;
  // Polar conserva el HMAC literal para endpoints anteriores a Standard Webhooks.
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

function crearServicioPolar({ db, insertLicencia, env = process.env, fetchPolar = fetch,
  firmar = lic.generarClave, ahora = Date.now, registrar = console.warn, avisarReembolso, fetchCorreo }) {
  const correos = crearCorreosPolar({ db, env, ahora, registrar, fetchCorreo });
  const secret = env.POLAR_WEBHOOK_SECRET;
  const conectado = env.POLAR_ENVIRONMENT === ENTORNO && Boolean(env.POLAR_ACCESS_TOKEN && secret);
  const optimaxId = env.POLAR_OPTIMAX_PC_PRODUCT_ID;
  const optimax = { id: optimaxId, precio: PRECIO, moneda: MONEDA, firmar,
    configurado: conectado && UUID.test(optimaxId || ''), habilitado: env.POLAR_ENABLED === 'true' };
  const signforgeId = env.POLAR_SIGNFORGE_PRODUCT_ID;
  const precio = Number(env.POLAR_SIGNFORGE_PRICE_MINOR);
  const moneda = env.POLAR_SIGNFORGE_CURRENCY;
  const signforge = { id: signforgeId, precio, moneda, habilitado: env.POLAR_SIGNFORGE_ENABLED === 'true',
    configurado: conectado && UUID.test(signforgeId || '') && signforgeId.toLowerCase() !== optimaxId?.toLowerCase() &&
      /^\d+$/.test(env.POLAR_SIGNFORGE_PRICE_MINOR || '') && Number.isSafeInteger(precio) && precio > 0 &&
      /^[a-z]{3}$/.test(moneda || '') };
  if (signforge.configurado) {
    try {
      signforge.firmar = crearFirmador(env.SIGNFORGE_PRIVATE_KEY, env.SIGNFORGE_PUBLIC_KEY);
    } catch {
      registrar('[Polar] claves_signforge_invalidas');
    }
  }
  const productos = new Map([[PRODUCTO, optimax], [SIGNFORGE, signforge]]);
  const descuentoId = env.POLAR_TEST_DISCOUNT_ID;
  const descuento = Number(env.POLAR_TEST_DISCOUNT_CENTS);
  const testConfigurado = optimax.configurado && env.POLAR_TEST_ENABLED === 'true' &&
    TOKEN.test(env.POLAR_TEST_TOKEN || '') && UUID.test(descuentoId || '') &&
    /^\d+$/.test(env.POLAR_TEST_DISCOUNT_CENTS || '') && descuento > 0 && descuento <= PRECIO;
  const fecha = () => new Date(ahora()).toISOString();
  const porId = id => db.prepare('SELECT * FROM polar_ordenes WHERE id=? AND entorno=?').get(id, ENTORNO);
  const porSolicitud = nonce => db.prepare('SELECT * FROM polar_ordenes WHERE solicitud_hash=? AND entorno=?')
    .get(hash(nonce), ENTORNO);
  const consultas = new Map();

  function ordenDeEvento(datos) {
    const meta = datos?.metadata;
    if (!meta || Boolean(meta.optimax_orden) === Boolean(meta.signforge_orden)) return null;
    const producto = meta.optimax_orden ? PRODUCTO : SIGNFORGE;
    const id = meta[METADATA_ORDEN[producto]];
    const orden = typeof id === 'string' && UUID.test(id) && porId(id);
    return orden?.producto === producto ? orden : null;
  }

  function permitePrueba(token) {
    return testConfigurado && typeof token === 'string' && TOKEN.test(token) &&
      iguales(hash(token), hash(env.POLAR_TEST_TOKEN));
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
      throw new FalloPolar('polar_inaccesible', 503);
    }
    if (!respuesta.ok) {
      const rechazo = [400, 401, 403, 404, 422, 429].includes(respuesta.status);
      throw new FalloPolar(rechazo ? 'polar_rechazo_solicitud' : 'polar_inaccesible', 503);
    }
    try {
      return await respuesta.json();
    } catch {
      throw new FalloPolar('polar_respuesta_invalida', 503);
    }
  }

  function autenticar(datos) {
    if (!UUID.test(datos?.orden || '') || !TOKEN.test(datos?.token || '')) {
      throw new FalloPolar('orden_no_encontrada', 404);
    }
    const orden = porId(datos.orden);
    if (!orden || !iguales(hash(datos.token), orden.token_hash)) {
      throw new FalloPolar('orden_no_encontrada', 404);
    }
    return orden;
  }

  function respuestaOrden(orden) {
    const r = { estado: orden.estado, checkout_url: null };
    if (orden.estado === 'esperando_pago' && Date.parse(orden.vence) > ahora()) r.checkout_url = orden.checkout_url;
    if (orden.error && (orden.estado === 'creando' || orden.producto === SIGNFORGE)) r.aviso = orden.error;
    if (['licencia_generada', 'activada'].includes(orden.estado)) {
      const licencia = orden.producto === SIGNFORGE ?
        db.prepare('SELECT clave FROM polar_signforge_licencias WHERE orden_id=?').get(orden.id) :
        db.prepare('SELECT clave FROM licencias WHERE id=?').get(orden.licencia_id);
      if (!licencia) throw new FalloPolar('licencia_no_disponible', 503);
      Object.assign(r, { nombre: orden.cliente, codigo: orden.codigo_dispositivo, clave: licencia.clave });
    }
    return r;
  }

  function coincideDescuento(orden, sesion) {
    const { discount_id: identificador, discount_amount: importe } = sesion;
    if (sesion.allow_discount_codes !== Boolean(orden.permite_cupon)) return false;
    if (!orden.permite_cupon) {
      return (identificador ?? null) === orden.polar_discount_id && importe === orden.descuento_esperado;
    }
    // En compras públicas Polar decide si el código es válido para este producto.
    // Su sesión autenticada es la fuente del descuento aceptado, junto con la orden pagada.
    return Number.isSafeInteger(importe) && importe >= 0 && importe <= orden.importe_esperado &&
      (identificador == null ? importe === 0 : typeof identificador === 'string' && UUID.test(identificador));
  }

  function coincideCheckout(orden, sesion) {
    return UUID.test(sesion?.id || '') &&
      (!orden.polar_checkout_id || orden.polar_checkout_id === sesion.id) &&
      UUID.test(sesion.organization_id || '') && sesion.metadata?.[METADATA_ORDEN[orden.producto]] === orden.id &&
      sesion.product_id === orden.polar_product_id &&
      UUID.test(sesion.product_price_id || '') &&
      (!orden.polar_price_id || orden.polar_price_id === sesion.product_price_id) &&
      sesion.product?.is_recurring === false &&
      sesion.currency === orden.moneda && sesion.amount === orden.importe_esperado &&
      coincideDescuento(orden, sesion);
  }

  function guardarSesion(orden, sesion) {
    const url = urlCheckout(sesion?.url);
    if (!coincideCheckout(orden, sesion) || !url || !Number.isFinite(Date.parse(sesion.expires_at))) return false;
    db.prepare("UPDATE polar_ordenes SET polar_checkout_id=?, polar_price_id=?, checkout_url=?, vence=?, " +
      "estado='esperando_pago', error=NULL, actualizado=? WHERE id=? AND estado='creando'")
      .run(sesion.id, sesion.product_price_id, url, sesion.expires_at, fecha(), orden.id);
    return true;
  }

  async function checkout(datos, tokenPrueba) {
    const producto = datos?.producto;
    const config = productos.get(producto);
    if (!config) {
      if (!optimax.configurado) throw new FalloPolar('tarjeta_no_disponible', 403);
      throw new FalloPolar('producto_invalido');
    }
    const prueba = producto === PRODUCTO && permitePrueba(tokenPrueba);
    if (!config.configurado) throw new FalloPolar('tarjeta_no_disponible', 403);
    if (typeof datos.nombre !== 'string' || /[\p{Cc}\p{Cf}]/u.test(datos.nombre)) throw new FalloPolar('nombre_invalido');
    const nombre = lic.normalizarNombre(datos.nombre);
    if (!nombre || Buffer.byteLength(nombre) > 80) throw new FalloPolar('nombre_invalido');
    let codigo;
    try {
      if (typeof datos.codigo !== 'string') throw new Error();
      codigo = lic.normalizarCodigo(datos.codigo);
    } catch {
      throw new FalloPolar('codigo_invalido');
    }
    const nonce = datos.solicitud ?? randomBytes(32).toString('base64url');
    if (typeof nonce !== 'string' || !TOKEN.test(nonce)) throw new FalloPolar('solicitud_invalida');

    let orden = porSolicitud(nonce);
    if (orden && (orden.producto !== producto || orden.cliente !== nombre || orden.codigo_dispositivo !== codigo)) {
      throw new FalloPolar('solicitud_en_uso', 409);
    }

    const id = orden?.id || randomUUID();
    // La solicitud aleatoria permite recuperar la orden si se pierde la primera respuesta.
    // Ni la solicitud ni el token que deriva Railway quedan en claro en SQLite.
    const token = createHmac('sha256', Buffer.from(nonce, 'base64url'))
      .update((producto === SIGNFORGE ? 'signforge' : 'optimax') + '/polar/production/' + id).digest('base64url');
    if (orden) return { orden: id, token, ...respuestaOrden(orden) };
    if ((!config.habilitado || !config.firmar || tokenPrueba) && !prueba) {
      throw new FalloPolar('tarjeta_no_disponible', 403);
    }
    if (prueba && db.prepare(
      "SELECT 1 FROM polar_ordenes WHERE entorno=? AND polar_discount_id=? AND estado NOT IN ('error','cancelada','vencida')"
    ).get(ENTORNO, descuentoId)) throw new FalloPolar('prueba_ya_emitida', 409);

    db.prepare("INSERT INTO polar_ordenes (id, solicitud_hash, token_hash, producto, cliente, codigo_dispositivo, " +
      "entorno, polar_product_id, polar_discount_id, descuento_esperado, importe_esperado, moneda, " +
      "permite_cupon, estado, creada, actualizado) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?, 'creando',?,?)")
      .run(id, hash(nonce), hash(token), producto, nombre, codigo, ENTORNO, config.id,
        prueba ? descuentoId : null, prueba ? descuento : 0, config.precio, config.moneda, prueba ? 0 : 1, fecha(), fecha());

    orden = porId(id);
    try {
      const sesion = await api('/checkouts/', {
        products: [config.id],
        currency: config.moneda,
        allow_discount_codes: Boolean(orden.permite_cupon),
        allow_trial: false,
        customer_name: nombre,
        metadata: { [METADATA_ORDEN[producto]]: id },
        ...(producto === PRODUCTO && env.POLAR_SUCCESS_URL ? { success_url: env.POLAR_SUCCESS_URL } : {}),
        ...(prueba ? { discount_id: descuentoId } : {}),
      });
      if (!guardarSesion(porId(id), sesion)) throw new FalloPolar('polar_precio_o_checkout_invalido', 503);
    } catch (error) {
      const terminal = ['polar_rechazo_solicitud', 'polar_precio_o_checkout_invalido'].includes(error.message);
      const motivo = error instanceof FalloPolar ? error.message : 'polar_error_interno';
      db.prepare("UPDATE polar_ordenes SET estado=?, error=?, actualizado=? WHERE id=? AND estado='creando'")
        .run(terminal ? 'error' : 'creando', motivo, fecha(), id);
      registrar('[Polar] ' + motivo);
    }
    return { orden: id, token, ...respuestaOrden(porId(id)) };
  }

  function coincidePago(orden, pago, sesion) {
    if (!coincideCheckout(orden, sesion) || !UUID.test(pago.id || '') ||
        pago.metadata?.[METADATA_ORDEN[orden.producto]] !== orden.id ||
        pago.checkout_id !== sesion.id || pago.product_id !== orden.polar_product_id ||
        pago.currency !== orden.moneda || pago.subscription_id != null ||
        pago.customer?.organization_id !== sesion.organization_id ||
        (pago.discount_id ?? null) !== (sesion.discount_id ?? null) ||
        !Array.isArray(pago.items) || pago.items.length !== 1 || pago.items[0].product_price_id !== sesion.product_price_id) return false;
    const { subtotal_amount: subtotal, discount_amount: descuentoFactura, net_amount: neto,
      tax_amount: impuesto, total_amount: total } = pago;
    if (![subtotal, descuentoFactura, neto, impuesto, total].every(v => Number.isSafeInteger(v) && v >= 0) ||
        neto + impuesto !== total || subtotal !== orden.importe_esperado || descuentoFactura !== sesion.discount_amount ||
        sesion.total_amount !== total ||
        sesion.net_amount !== neto || (sesion.tax_amount ?? 0) !== impuesto) return false;
    const precioDescontado = orden.importe_esperado - descuentoFactura;
    return sesion.tax_behavior === 'inclusive' ? total === precioDescontado :
      neto === precioDescontado;
  }

  async function procesarPago(pago, reembolso = false, sesionConfirmada = null) {
    let orden = ordenDeEvento(pago);
    if (!orden || !UUID.test(pago.checkout_id || '') || pago.product_id !== orden.polar_product_id ||
        (orden.polar_order_id && orden.polar_order_id !== pago.id)) return;
    const id = orden.id;
    const totalReembolsado = pago.status === 'refunded';
    if (reembolso ? (!totalReembolsado && pago.status !== 'partially_refunded') :
      (pago.paid !== true || pago.status !== 'paid' || emitida(orden) || orden.estado === 'reembolsada')) return;

    const sesion = sesionConfirmada || await api('/checkouts/' + pago.checkout_id);
    if (!coincidePago(orden, pago, sesion)) {
      registrar('[Polar] pago_no_coincide');
      return;
    }

    let avisar = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      orden = porId(id);
      const otra = db.prepare('SELECT id FROM polar_ordenes WHERE entorno=? AND polar_order_id=?').get(ENTORNO, pago.id);
      if ((!otra || otra.id === id) && coincidePago(orden, pago, sesion)) {
        if (reembolso && orden.reembolso !== 'refunded' && orden.reembolso !== pago.status) {
          db.prepare('UPDATE polar_ordenes SET estado=?, reembolso=?, polar_order_id=?, ' +
            'polar_checkout_id=?, polar_price_id=?, actualizado=? WHERE id=?')
            .run(totalReembolsado ? 'reembolsada' : orden.estado, pago.status, pago.id, sesion.id,
              sesion.product_price_id, fecha(), id);
          avisar = true;
        } else if (!reembolso && !emitida(orden) && orden.estado !== 'reembolsada') {
          let licenciaId = null;
          if (orden.producto === SIGNFORGE) {
            if (!signforge.firmar) throw new FalloPolar('firma_signforge_no_disponible', 503);
            const clave = signforge.firmar(orden.cliente, orden.codigo_dispositivo, ahora());
            db.prepare('INSERT INTO polar_signforge_licencias (orden_id, clave) VALUES (?,?)').run(id, clave);
          } else {
            const clave = firmar(orden.cliente, orden.codigo_dispositivo);
            licenciaId = insertLicencia({ cliente: orden.cliente, codigo: orden.codigo_dispositivo, clave });
          }
          db.prepare("UPDATE polar_ordenes SET estado='licencia_generada', polar_order_id=?, polar_checkout_id=?, " +
            'polar_price_id=?, importe_pagado=?, email=?, licencia_id=?, pagada=?, actualizado=?, error=NULL WHERE id=?')
            .run(pago.id, sesion.id, sesion.product_price_id, pago.total_amount, pago.customer?.email || null,
              licenciaId, fecha(), fecha(), id);
          correos.encolar(orden, pago.customer?.email);
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (avisar) {
      registrar('[Polar] reembolso ' + pago.status + ' orden ' + id);
      if (avisarReembolso) Promise.resolve().then(() => avisarReembolso(id, pago.status, orden.producto))
        .catch(() => registrar('[Polar] aviso_reembolso_no_enviado'));
    }
  }

  async function reconciliar(orden) {
    const sesion = await api('/checkouts/' + orden.polar_checkout_id);
    if (!coincideCheckout(orden, sesion)) throw new FalloPolar('polar_respuesta_invalida', 503);
    if (sesion.status === 'open') return;
    const lista = await api('/orders/?checkout_id=' + sesion.id + '&limit=10');
    if (!Array.isArray(lista.items) || Number(lista.pagination?.max_page ?? 1) > 1) {
      throw new FalloPolar('polar_respuesta_invalida', 503);
    }
    for (const pago of lista.items) {
      if (pago.checkout_id !== sesion.id) throw new FalloPolar('polar_respuesta_invalida', 503);
      if (['refunded', 'partially_refunded'].includes(pago.status)) await procesarPago(pago, true, sesion);
      else if (pago.status === 'paid') await procesarPago(pago, false, sesion);
    }
    if (lista.items.every(pago => pago.status === 'void')) {
      const terminal = { expired: 'vencida', failed: 'cancelada' }[sesion.status];
      if (terminal) db.prepare("UPDATE polar_ordenes SET estado=?, actualizado=? WHERE id=? AND estado='esperando_pago'")
        .run(terminal, fecha(), orden.id);
    }
  }

  async function recuperarCreacion(orden) {
    // Antes de ofrecer otra compra, buscar una sesión creada cuya respuesta no llegó.
    const desde = Date.parse(orden.creada) - 10000;
    for (let pagina = 1; pagina <= 3; pagina++) {
      const lista = await api('/checkouts/?product_id=' + orden.polar_product_id +
        '&sorting=-created_at&limit=100&page=' + pagina);
      if (!Array.isArray(lista.items) || !Number.isInteger(lista.pagination?.max_page)) {
        throw new FalloPolar('polar_respuesta_invalida', 503);
      }
      const sesion = lista.items.find(item => item.metadata?.[METADATA_ORDEN[orden.producto]] === orden.id);
      if (sesion) {
        if (!guardarSesion(porId(orden.id), sesion)) throw new FalloPolar('polar_respuesta_invalida', 503);
        return;
      }
      if (pagina >= lista.pagination.max_page || lista.items.some(item => Date.parse(item.created_at) < desde)) {
        // Una orden que sigue «creando» nunca entregó una URL al cliente.
        db.prepare("UPDATE polar_ordenes SET estado='error', error='checkout_no_encontrado', " +
          "actualizado=? WHERE id=? AND estado='creando'").run(fecha(), orden.id);
        return;
      }
    }
  }

  async function estado(datos) {
    const orden = autenticar(datos);
    if (productos.get(orden.producto)?.configurado && ['esperando_pago', 'creando'].includes(orden.estado)) {
      let pendiente = consultas.get(orden.id);
      const vencida = Date.parse(orden.vence) <= ahora();
      const ultima = Date.parse(orden.consultada || orden.creada);
      const creando = orden.estado === 'creando';
      const intervalo = creando ? 90000 : vencida && !orden.consultada ? 0 : 30000;
      if (!pendiente && ahora() - ultima >= intervalo) {
        db.prepare('UPDATE polar_ordenes SET consultada=? WHERE id=?').run(fecha(), orden.id);
        pendiente = (creando ? recuperarCreacion(orden) : reconciliar(orden)).finally(() => consultas.delete(orden.id));
        consultas.set(orden.id, pendiente);
      }
      if (pendiente) await pendiente;
    }
    return respuestaOrden(porId(orden.id));
  }

  async function webhook(raw, headers) {
    if (!optimax.configurado && !signforge.configurado) throw new FalloPolar('polar_no_configurado', 503);
    if (!verificarFirma(raw, headers, secret, ahora())) throw new FalloPolar('firma_invalida', 401);
    let evento;
    try {
      evento = JSON.parse(raw);
    } catch {
      throw new FalloPolar('evento_invalido');
    }
    const data = evento?.data;
    if (evento?.type === 'order.paid') await procesarPago(data);
    else if (evento?.type === 'order.refunded') await procesarPago(data, true);
    else if (['checkout.created', 'checkout.expired'].includes(evento?.type)) {
      const orden = ordenDeEvento(data);
      if (orden && guardarSesion(orden, data) && evento.type === 'checkout.expired' &&
          !emitida(orden) && !TERMINALES.has(orden.estado)) {
        await reconciliar(porId(orden.id));
      }
    }
    return { recibido: true };
  }

  function confirmada(datos) {
    const orden = autenticar(datos);
    db.prepare("UPDATE polar_ordenes SET activada=?, actualizado=?, estado='activada' WHERE id=? AND estado='licencia_generada'")
      .run(fecha(), fecha(), orden.id);
    return { estado: porId(orden.id).estado };
  }

  function disponible(token, producto = PRODUCTO) {
    const config = productos.get(producto);
    const activa = Boolean(config?.configurado && config.habilitado && config.firmar);
    return { disponible: activa || (producto === PRODUCTO && permitePrueba(token)) };
  }

  return { disponible,
    checkout, estado, webhook, confirmada, iniciarCorreos: correos.iniciar, procesarCorreos: correos.procesar };
}

function instalarPolar(app, express, servicio) {
  const router = express.Router();
  const tasas = new Map();
  let ultimoMinuto;
  const limite = (grupo, maximo) => (req, res, next) => {
    const minuto = Math.floor(Date.now() / 60000);
    if (ultimoMinuto !== minuto) {
      tasas.clear();
      ultimoMinuto = minuto;
    }
    // Detrás de Railway se acepta solo el último salto informado por su proxy.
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
      if (!(error instanceof FalloPolar)) console.warn('[Polar] error_interno');
      res.status(error instanceof FalloPolar ? error.estado : 503)
        .json({ error: error instanceof FalloPolar ? error.message : 'error_interno' });
    }
  };

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.post('/webhook', express.raw({ type: 'application/json', limit: '256kb', inflate: false }),
    manejar(req => servicio.webhook(req.body, req.headers)));
  router.use(express.json({ limit: '4kb', inflate: false }));
  router.get('/disponible', limite('disponible', 120),
    manejar(req => servicio.disponible(req.get('X-OPTIMAX-Polar-Test'), req.query.producto)));
  router.post('/checkout', limite('checkout', 12), manejar(req => servicio.checkout(req.body, req.get('X-OPTIMAX-Polar-Test'))));
  router.post('/estado', limite('estado', 120), manejar(req => servicio.estado(req.body)));
  router.post('/activacion-confirmada', limite('estado', 120), manejar(req => servicio.confirmada(req.body)));
  router.use((error, req, res, next) => {
    res.status(error.status >= 400 && error.status < 500 ? error.status : 503).json({ error: 'solicitud_invalida' });
  });
  app.use('/polar', router);
}

module.exports = { crearServicioPolar, instalarPolar, migrarPolar };
