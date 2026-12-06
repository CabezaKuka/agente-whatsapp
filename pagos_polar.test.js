
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createHmac, generateKeyPairSync, randomBytes, randomUUID, verify } = require('node:crypto');
const lic = require('./licencias');
const { crearServicioPolar, migrarPolar } = require('./pagos_polar');

const uuid = () => randomUUID();
const token = () => randomBytes(32).toString('base64url');

function armar(t, opciones = {}, fetchCorreo) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE licencias (id INTEGER PRIMARY KEY, fecha TEXT, cliente TEXT, codigo_pc TEXT, clave TEXT)');
  db.exec('CREATE TABLE licencias_tach (id INTEGER PRIMARY KEY); CREATE TABLE pwa_ordenes (id INTEGER PRIMARY KEY)');
  db.exec("INSERT INTO licencias VALUES (1,'anterior','Anterior','ABCDEFGH2345','conservada'); " +
    'INSERT INTO licencias_tach VALUES (1); INSERT INTO pwa_ordenes VALUES (1);');
  migrarPolar(db);
  migrarPolar(db);
  const codigo = 'ABCD-EFGH-2345';
  const claveAnterior = db.prepare("SELECT clave FROM licencias WHERE id=1");
  assert.equal(claveAnterior.get().clave, 'conservada');
  assert.equal(db.prepare('SELECT id FROM licencias_tach').get().id, 1);
  assert.equal(db.prepare('SELECT id FROM pwa_ordenes').get().id, 1);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publica = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const secreto = randomBytes(32);
  const env = {
    POLAR_ENVIRONMENT: 'production', POLAR_ENABLED: 'true', POLAR_ACCESS_TOKEN: 'mock',
    POLAR_OPTIMAX_PC_PRODUCT_ID: uuid(), POLAR_WEBHOOK_SECRET: 'whsec_' + secreto.toString('base64'),
    ...opciones,
  };
  const proveedor = {
    sesion: null, pedidos: 0, obtener: [], rechazar: null, perderRespuesta: false,
    sesiones: new Map(), lista: [], listadoSesiones: [], emitir: 0,
    fecha: Date.parse('2026-12-01T17:00:00Z'),
  };
  const avisos = [];
  const producto = env.POLAR_OPTIMAX_PC_PRODUCT_ID;
  const organization = uuid();
  const idPrecio = uuid();

  async function fetchPolar(url, req) {
    assert.equal(new URL(url).origin, 'https://api.polar.sh');
    if (req.method === 'POST') {
      proveedor.pedidos++;
      if (proveedor.rechazar) return new Response('{}', { status: proveedor.rechazar });
      const b = JSON.parse(req.body);
      const deSignForge = b.products[0] === env.POLAR_SIGNFORGE_PRODUCT_ID;
      const importe = deSignForge ? Number(env.POLAR_SIGNFORGE_PRICE_MINOR) : 4900;
      assert.deepEqual(b.products, [deSignForge ? env.POLAR_SIGNFORGE_PRODUCT_ID : producto]);
      assert.equal(b.currency, deSignForge ? env.POLAR_SIGNFORGE_CURRENCY : 'usd');
      assert.equal(b.allow_discount_codes, !b.discount_id);
      assert.equal(b.success_url, undefined);
      const descuento = b.discount_id ? Number(env.POLAR_TEST_DISCOUNT_CENTS) : 0;
      proveedor.sesion = {
        id: uuid(), url: 'https://polar.sh/checkout/polar_c_mock',
        expires_at: new Date(proveedor.fecha + 60000).toISOString(), status: 'open',
        metadata: b.metadata, product_id: b.products[0], product_price_id: idPrecio,
        product: { is_recurring: false }, allow_discount_codes: b.allow_discount_codes,
        currency: b.currency, discount_id: b.discount_id || null,
        organization_id: organization, amount: importe, discount_amount: descuento,
        tax_amount: null, net_amount: importe - descuento, total_amount: importe - descuento,
      };
      proveedor.sesiones.set(proveedor.sesion.id, proveedor.sesion);
      if (proveedor.perderRespuesta) throw new Error('mock timeout');
      return Response.json(proveedor.sesion, { status: 201 });
    }
    proveedor.obtener.push(url);
    if (url.includes('/orders/')) return Response.json({ items: proveedor.lista, pagination: { max_page: 1 } });
    if (url.includes('/checkouts/?')) return Response.json({ items: proveedor.listadoSesiones, pagination: { max_page: 1 } });
    return Response.json(proveedor.sesiones.get(url.split('/').at(-1)) || proveedor.sesion);
  }

  function firmar(nombre, dispositivo) {
    proveedor.emitir++;
    const anterior = process.env.OPTIMAX_PRIVATE_KEY;
    process.env.OPTIMAX_PRIVATE_KEY = key;
    try {
      return lic.generarClave(nombre, dispositivo, { llavePublica: publica, dias: 2000 });
    } finally {
      if (anterior === undefined) delete process.env.OPTIMAX_PRIVATE_KEY;
      else process.env.OPTIMAX_PRIVATE_KEY = anterior;
    }
  }

  function servicio(config = env) {
    return crearServicioPolar({
      db, env: config, fetchPolar, fetchCorreo, firmar, ahora: () => proveedor.fecha, registrar: () => {},
      avisarReembolso: (orden, estado) => avisos.push({ orden, estado }),
      insertLicencia: ({ cliente, codigo: dispositivo, clave }) => db.prepare(
        "INSERT INTO licencias (fecha,cliente,codigo_pc,clave) VALUES ('fecha',?,?,?)"
      ).run(cliente, dispositivo, clave).lastInsertRowid,
    });
  }

  function solicitud(cambios = {}) {
    return { producto: 'optimax_pc', nombre: 'Corte Ejemplo', codigo, solicitud: token(), ...cambios };
  }

  function pago({ impuesto = 0, inclusivo = false, sesion = proveedor.sesion, ...campos } = {}) {
    sesion.status = 'succeeded';
    sesion.tax_behavior = inclusivo ? 'inclusive' : 'exclusive';
    sesion.tax_amount = impuesto;
    sesion.net_amount = sesion.amount - sesion.discount_amount - (inclusivo ? impuesto : 0);
    sesion.total_amount = sesion.net_amount + impuesto;
    return {
      id: uuid(), checkout_id: sesion.id, status: 'paid', paid: true, currency: sesion.currency,
      product_id: sesion.product_id, metadata: sesion.metadata, discount_id: sesion.discount_id,
      customer: { organization_id: organization, email: 'prueba@example.invalid' },
      items: [{ product_price_id: idPrecio }], subtotal_amount: sesion.amount, discount_amount: sesion.discount_amount,
      net_amount: sesion.net_amount, total_amount: sesion.total_amount, tax_amount: impuesto, ...campos,
    };
  }

  function evento(type, data, opciones = {}) {
    const id = uuid();
    const fecha = String(Math.floor(proveedor.fecha / 1000) - (opciones.antiguo ? 301 : 0));
    const raw = Buffer.from(JSON.stringify({ type, data }) + '\n');
    const llave = opciones.invalido ? 'otra' : opciones.legado ? env.POLAR_WEBHOOK_SECRET : secreto;
    const hmac = createHmac('sha256', llave).update(id + '.' + fecha + '.').update(raw).digest('base64');
    const headers = { 'webhook-id': id, 'webhook-timestamp': fecha, 'webhook-signature': 'v1,' + hmac };
    return [raw, headers];
  }

  return { servicio, db, proveedor, solicitud, evento, pago, env, codigo, publica, avisos };
}

function configurarSignForge() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { publicKey, env: {
    POLAR_SIGNFORGE_ENABLED: 'true',
    POLAR_SIGNFORGE_PRODUCT_ID: uuid(),
    POLAR_SIGNFORGE_PRICE_MINOR: '3900',
    POLAR_SIGNFORGE_CURRENCY: 'usd',
    SIGNFORGE_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    SIGNFORGE_PUBLIC_KEY: Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64'),
  } };
}

test('un webhook procesa SignForge y una compra previa de optiMAX, con claves y correos por producto', async t => {
  const respaldo = [];
  const sfg = configurarSignForge();
  const f = armar(t, {
    ...sfg.env,
    POLAR_EMAIL_ENABLED: 'true', RESEND_API_KEY: 'mock', POLAR_EMAIL_FROM: 'licencias@example.invalid',
  }, async (_url, opciones) => {
    respaldo.push({ ...JSON.parse(opciones.body), idempotencia: opciones.headers['Idempotency-Key'] });
    return new Response(null, { status: 201 });
  });
  const pedido = f.solicitud();
  const optimax = await f.servicio({ ...f.env, POLAR_SIGNFORGE_PRODUCT_ID: undefined }).checkout(pedido);
  const sesionOptimax = f.proveedor.sesion;
  const api = f.servicio();
  assert.equal(api.disponible().disponible, true);
  assert.equal(api.disponible(undefined, 'signforge_pro').disponible, true);
  assert.equal((await api.checkout(pedido)).token, optimax.token);
  await assert.rejects(api.checkout({ ...pedido, producto: 'signforge_pro' }), /solicitud_en_uso/);
  const signforge = await api.checkout(f.solicitud({ producto: 'signforge_pro' }));
  assert.deepEqual(f.proveedor.sesion.metadata, { signforge_orden: signforge.orden });
  const pagoSfg = f.pago();
  await api.webhook(...f.evento('order.paid', { ...pagoSfg, product_id: f.env.POLAR_OPTIMAX_PC_PRODUCT_ID }));
  await api.webhook(...f.evento('order.paid', { ...pagoSfg, metadata: { optimax_orden: signforge.orden } }));
  assert.equal((await api.estado(signforge)).estado, 'esperando_pago');

  const pagoOptimax = f.pago({ sesion: sesionOptimax });
  // Pausar SignForge frena nuevas ventas y deja finalizar las que ya empezaron.
  const pausado = f.servicio({ ...f.env, ...sfg.env, POLAR_SIGNFORGE_ENABLED: 'false' });
  await Promise.all([
    pausado.webhook(...f.evento('order.paid', pagoSfg)),
    pausado.webhook(...f.evento('order.paid', pagoSfg)),
    pausado.webhook(...f.evento('order.paid', pagoOptimax)),
  ]);
  const claveSfg = (await pausado.estado(signforge)).clave;
  assert.match(claveSfg, /^SFG1-/);
  const raw = Buffer.from(claveSfg.slice(5), 'base64url');
  assert.equal(raw[0], 1);
  assert.equal(raw.subarray(1, 13).toString(), f.codigo.replace(/-/g, ''));
  assert.equal(verify(null, raw.subarray(0, -64), sfg.publicKey, raw.subarray(-64)), true);
  assert.match((await pausado.estado(optimax)).clave, /^NCNC1-/);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM polar_signforge_licencias').get().n, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM licencias').get().n, 2);
  assert.equal(pausado.confirmada(signforge).estado, 'activada');
  await pausado.procesarCorreos();
  assert.equal(respaldo.find(x => x.idempotencia === 'signforge-licencia/' + signforge.orden).subject, 'Tu licencia de SignForge Pro');
  assert.equal(respaldo.find(x => x.idempotencia === 'optimax-licencia/' + optimax.orden).subject, 'Tu licencia de optiMAX PRO');
});

test('un producto o par de firma inválido de SignForge deja operativo optiMAX', async t => {
  const f = armar(t);
  const sfg = configurarSignForge();
  for (const datos of [
    { POLAR_SIGNFORGE_ENABLED: 'false' },
    { POLAR_SIGNFORGE_PRODUCT_ID: f.env.POLAR_OPTIMAX_PC_PRODUCT_ID.toUpperCase() },
    { SIGNFORGE_PUBLIC_KEY: 'incorrecta' },
    { POLAR_SIGNFORGE_PRICE_MINOR: '' },
  ]) {
    const api = f.servicio({ ...f.env, ...sfg.env, ...datos });
    assert.equal(api.disponible().disponible, true);
    assert.equal(api.disponible(undefined, 'signforge_pro').disponible, false);
    await assert.rejects(api.checkout(f.solicitud({ producto: 'signforge_pro' })), /tarjeta_no_disponible/);
    assert.equal((await api.checkout(f.solicitud())).estado, 'esperando_pago');
  }
});

test('habilitación y validación de nombre, PC, producto y credenciales', async t => {
  const f = armar(t);
  const api = f.servicio();
  assert.equal(f.servicio({ ...f.env, POLAR_ENABLED: 'false' }).disponible().disponible, false);
  assert.equal(f.servicio({ ...f.env, POLAR_ENVIRONMENT: 'sandbox' }).disponible().disponible, false);
  await assert.rejects(f.servicio({ ...f.env, POLAR_ENABLED: 'false' }).checkout(f.solicitud()), /tarjeta_no_disponible/);
  await assert.rejects(api.checkout(f.solicitud({ producto: 'optitach' })), /producto_invalido/);
  await assert.rejects(api.checkout(f.solicitud({ codigo: 'no' })), /codigo_invalido/);
  await assert.rejects(api.checkout(f.solicitud({ nombre: 'á'.repeat(41) })), /nombre_invalido/);
  await assert.rejects(api.checkout(f.solicitud({ nombre: '    ' })), /nombre_invalido/);
  f.proveedor.rechazar = 401;
  const orden = await api.checkout(f.solicitud());
  assert.equal(orden.estado, 'error');
  assert.equal(orden.checkout_url, null);
  assert.equal(f.servicio({ ...f.env, POLAR_ACCESS_TOKEN: '' }).disponible().disponible, false);
  assert.equal(f.proveedor.emitir, 0);
});

test('checkout repetido, respuesta perdida y recuperación con el mismo token tras reiniciar', async t => {
  const f = armar(t);
  const datos = f.solicitud();
  const api = f.servicio();
  f.proveedor.perderRespuesta = true;
  const [a, b] = await Promise.all([api.checkout(datos), api.checkout(datos)]);
  assert.equal(a.orden, b.orden);
  assert.equal(a.token, b.token);
  assert.equal(a.estado, 'creando');
  assert.equal(f.proveedor.pedidos, 1);
  const nuevo = f.servicio({ ...f.env, POLAR_ENABLED: 'false' });
  await nuevo.webhook(...f.evento('checkout.created', f.proveedor.sesion));
  const recuperada = await nuevo.checkout(datos);
  assert.equal(recuperada.token, a.token);
  assert.equal(recuperada.estado, 'esperando_pago');
  assert.equal(recuperada.checkout_url, f.proveedor.sesion.url);
  assert.equal((await nuevo.estado(a)).clave, undefined);
  assert.equal(f.db.prepare('SELECT typeof(token_hash) tipo FROM polar_ordenes').get().tipo, 'blob');
});

test('firma, producto, importe, moneda, orden pendiente y repetición concurrente', async t => {
  const f = armar(t);
  const api = f.servicio();
  const compra = await api.checkout(f.solicitud());
  const orden = f.pago({ impuesto: 686 });
  await assert.rejects(api.webhook(...f.evento('order.paid', orden, { invalido: true })), /firma_invalida/);
  await assert.rejects(api.webhook(...f.evento('order.paid', orden, { antiguo: true })), /firma_invalida/);
  await assert.rejects(api.estado({ ...compra, token: token() }), /orden_no_encontrada/);
  for (const campos of [
    { currency: 'eur' }, { product_id: uuid() }, { total_amount: 1 }, { subtotal_amount: 1 },
    { discount_id: uuid() }, { discount_amount: 1 }, { tax_amount: 1 }, { status: 'pending', paid: false },
  ]) await api.webhook(...f.evento('order.paid', { ...orden, ...campos }));
  assert.equal((await api.estado(compra)).estado, 'esperando_pago');

  const evento = f.evento('order.paid', orden, { legado: true });
  await Promise.all([api.webhook(...evento), api.webhook(...evento), api.webhook(...evento)]);
  const respuesta = await f.servicio().estado(compra);
  assert.equal(respuesta.estado, 'licencia_generada');
  assert.equal(f.proveedor.emitir, 1);
  assert.equal(lic.verificarClave(respuesta.clave, f.codigo, f.publica).nombre, 'Corte Ejemplo');
  assert.equal(f.db.prepare('SELECT importe_pagado FROM polar_ordenes').get().importe_pagado, 5586);
  assert.equal(api.confirmada(compra).estado, 'activada');
  assert.equal((await api.estado(compra)).clave, respuesta.clave);
});

for (const [descuento, titulo] of [[4900, '100 %'], [4400, 'importe reducido']]) {
  test('prueba privada de ' + titulo + ' con checkout público apagado', async t => {
    const f = armar(t, {
      POLAR_ENABLED: 'false', POLAR_TEST_ENABLED: 'true', POLAR_TEST_TOKEN: token(),
      POLAR_TEST_DISCOUNT_ID: uuid(), POLAR_TEST_DISCOUNT_CENTS: String(descuento),
    });
    const api = f.servicio();
    const datos = f.solicitud({ discount_id: uuid() });
    assert.equal(api.disponible().disponible, false);
    assert.equal(api.disponible(f.env.POLAR_TEST_TOKEN).disponible, true);
    await assert.rejects(api.checkout(datos, token()), /tarjeta_no_disponible/);
    const compra = await api.checkout(datos, f.env.POLAR_TEST_TOKEN);
    await assert.rejects(api.checkout(f.solicitud(), f.env.POLAR_TEST_TOKEN), /prueba_ya_emitida/);

    const impuesto = descuento === 4900 ? 0 : 75;
    const orden = f.pago({ impuesto, inclusivo: true });
    await api.webhook(...f.evento('order.paid', { ...orden, discount_id: uuid() }));
    await api.webhook(...f.evento('order.paid', { ...orden, discount_amount: descuento - 1 }));
    assert.equal((await api.estado(compra)).estado, 'esperando_pago');
    const apagado = f.servicio({ ...f.env, POLAR_TEST_ENABLED: 'false' });
    await apagado.webhook(...f.evento('order.paid', orden));
    assert.equal((await apagado.estado(compra)).estado, 'licencia_generada');
    assert.equal(f.db.prepare('SELECT importe_pagado FROM polar_ordenes').get().importe_pagado, 4900 - descuento);
  });
}

test('vencimiento, fallo y recuperación de pago desde API aunque falte el webhook', async t => {
  for (const [situacion, esperado] of [['expired', 'vencida'], ['failed', 'cancelada'], ['succeeded', 'licencia_generada']]) {
    const f = armar(t);
    const api = f.servicio();
    const compra = await api.checkout(f.solicitud());
    f.proveedor.fecha += 65000;
    if (situacion === 'succeeded') f.proveedor.lista = [f.pago()];
    f.proveedor.sesion.status = situacion;
    assert.equal((await api.estado(compra)).estado, esperado);
    assert.ok(f.proveedor.obtener.some(url => url.includes('checkout_id=')));
  }
});

test('reembolso registrado una sola vez, incluso si llega antes que el pago', async t => {
  const f = armar(t);
  const api = f.servicio();
  const compra = await api.checkout(f.solicitud());
  const orden = f.pago();
  const refund = f.evento('order.refunded', { ...orden, status: 'refunded' });
  await api.webhook(...refund);
  await api.webhook(...refund);
  await api.webhook(...f.evento('order.paid', orden));
  assert.equal((await api.estado(compra)).estado, 'reembolsada');
  assert.equal(f.proveedor.emitir, 0);
  assert.equal(f.avisos.length, 1);
});

test('busca por metadata si se perdieron la respuesta de Polar y checkout.created', async t => {
  for (const existe of [true, false]) {
    const f = armar(t);
    const api = f.servicio();
    f.proveedor.perderRespuesta = true;
    const compra = await api.checkout(f.solicitud());
    assert.equal(compra.estado, 'creando');
    f.proveedor.fecha += 120000;
    if (existe) {
      f.proveedor.sesion.expires_at = new Date(f.proveedor.fecha + 60000).toISOString();
      f.proveedor.listadoSesiones = [f.proveedor.sesion];
    }
    const resultado = await api.estado(compra);
    assert.equal(resultado.estado, existe ? 'esperando_pago' : 'error');
    assert.equal(resultado.checkout_url, existe ? f.proveedor.sesion.url : null);
    assert.equal(f.proveedor.pedidos, 1);
  }
});

test('un fallo de persistencia revierte también la licencia antes de reintentar', async t => {
  const f = armar(t);
  const api = f.servicio();
  const compra = await api.checkout(f.solicitud());
  const evento = f.evento('order.paid', f.pago());
  f.db.exec("CREATE TRIGGER fallo BEFORE UPDATE OF licencia_id ON polar_ordenes BEGIN SELECT RAISE(ABORT, 'mock'); END");
  await assert.rejects(api.webhook(...evento), /mock/);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM licencias').get().n, 1);
  assert.equal((await api.estado(compra)).estado, 'esperando_pago');
  f.db.exec('DROP TRIGGER fallo');
  await api.webhook(...evento);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM licencias').get().n, 2);
  assert.equal((await api.estado(compra)).estado, 'licencia_generada');
});

test('una compra con cupón encola el correo una vez y reintenta tras un reinicio', async t => {
  const solicitudes = [];
  const f = armar(t, {
    POLAR_EMAIL_ENABLED: 'true', RESEND_API_KEY: 'mock',
    POLAR_EMAIL_FROM: 'optiMAX <licencias@example.invalid>',
    POLAR_EMAIL_REPLY_TO: 'soporte@example.invalid',
  }, async (url, req) => {
    solicitudes.push({ url, id: req.headers['Idempotency-Key'], datos: JSON.parse(req.body) });
    if (solicitudes.length === 1) throw new Error('mock timeout');
    return new Response('{}', { status: 200 });
  });
  const api = f.servicio();
  const compra = await api.checkout(f.solicitud());
  await api.procesarCorreos();
  assert.equal(solicitudes.length, 0);
  f.proveedor.sesion.discount_id = uuid();
  f.proveedor.sesion.discount_amount = 4400;
  const evento = f.evento('order.paid', f.pago());
  await Promise.all([api.webhook(...evento), api.webhook(...evento)]);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM polar_correos').get().n, 1);
  await api.procesarCorreos();
  assert.equal(solicitudes.length, 1);
  const licencia = await api.estado(compra);
  assert.equal(licencia.estado, 'licencia_generada');

  f.proveedor.fecha += 65000;
  const nuevo = f.servicio();
  await nuevo.procesarCorreos();
  await nuevo.procesarCorreos();
  assert.equal(solicitudes.length, 2);
  assert.deepEqual(solicitudes[0], solicitudes[1]);
  const { url, datos } = solicitudes[1];
  assert.equal(url, 'https://api.resend.com/emails');
  assert.deepEqual(datos.to, ['prueba@example.invalid']);
  assert.equal(datos.reply_to, 'soporte@example.invalid');
  assert.ok(datos.text.includes(licencia.clave));
  assert.ok(datos.text.includes(f.codigo));
  assert.equal(f.db.prepare('SELECT estado FROM polar_correos').get().estado, 'aceptado');
});

test('un pago de prueba nunca encola un correo de cliente', async t => {
  const f = armar(t, {
    POLAR_EMAIL_ENABLED: 'true', RESEND_API_KEY: 'mock', POLAR_EMAIL_FROM: 'licencias@example.invalid',
    POLAR_ENABLED: 'false', POLAR_TEST_ENABLED: 'true', POLAR_TEST_TOKEN: token(),
    POLAR_TEST_DISCOUNT_ID: uuid(), POLAR_TEST_DISCOUNT_CENTS: '4900',
  }, () => assert.fail('Se intentó enviar un correo durante una prueba'));
  const api = f.servicio();
  const compra = await api.checkout(f.solicitud(), f.env.POLAR_TEST_TOKEN);
  await api.webhook(...f.evento('order.paid', f.pago()));
  await api.procesarCorreos();
  assert.equal((await api.estado(compra)).estado, 'licencia_generada');
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM polar_correos').get().n, 0);
});

test('un cupón aplicado dentro de Polar reduce 49 a 5 USD y emite una sola licencia', async t => {
  const f = armar(t);
  const api = f.servicio();
  // El cliente de escritorio no puede fijar ningún descuento al solicitar la sesión.
  const compra = await api.checkout(f.solicitud({ discount_id: uuid(), discount_amount: 4400 }));
  assert.equal(compra.estado, 'esperando_pago');
  assert.equal(f.proveedor.sesion.amount, 4900);
  assert.equal(f.proveedor.sesion.discount_id, null);
  assert.equal(f.proveedor.sesion.allow_discount_codes, true);

  // Después de crear la sesión, Polar valida el código que el comprador ingresó.
  f.proveedor.sesion.discount_id = uuid();
  f.proveedor.sesion.discount_amount = 4400;
  const pago = f.pago({ impuesto: 105 });
  assert.equal(pago.net_amount, 500);
  assert.equal(pago.total_amount, 605);
  await api.webhook(...f.evento('order.paid', { ...pago, paid: false, status: 'pending' }));
  await api.webhook(...f.evento('order.paid', { ...pago, discount_id: uuid() }));
  await api.webhook(...f.evento('order.paid', { ...pago, discount_amount: 4300 }));
  await api.webhook(...f.evento('order.paid', { ...pago, subtotal_amount: 500 }));
  assert.equal((await api.estado(compra)).estado, 'esperando_pago');

  const evento = f.evento('order.paid', pago);
  await Promise.all([api.webhook(...evento), api.webhook(...evento)]);
  const confirmada = await api.estado(compra);
  assert.equal(confirmada.estado, 'licencia_generada');
  assert.equal(lic.verificarClave(confirmada.clave, confirmada.codigo, f.publica).nombre, 'Corte Ejemplo');
  assert.equal(f.proveedor.emitir, 1);
});

test('un cupón debe estar asociado a un descuento válido en la sesión autenticada de Polar', async t => {
  const f = armar(t);
  const api = f.servicio();
  const compra = await api.checkout(f.solicitud());
  f.proveedor.sesion.discount_amount = 4400;
  await api.webhook(...f.evento('order.paid', f.pago()));
  f.proveedor.sesion.discount_id = uuid();
  f.proveedor.sesion.discount_amount = 5000;
  await api.webhook(...f.evento('order.paid', f.pago()));
  assert.equal((await api.estado(compra)).estado, 'esperando_pago');
  assert.equal(f.proveedor.emitir, 0);
});

test('la migración conserva la recuperación de una compra abierta antes de habilitar cupones', async t => {
  const f = armar(t);
  const api = f.servicio();
  const compra = await api.checkout(f.solicitud());

  // Recrea en SQLite el esquema y el checkout de una compra anterior al despliegue.
  f.db.exec('ALTER TABLE polar_ordenes DROP COLUMN permite_cupon');
  f.proveedor.sesion.allow_discount_codes = false;
  migrarPolar(f.db);
  migrarPolar(f.db);
  assert.equal(f.db.prepare('SELECT permite_cupon FROM polar_ordenes').get().permite_cupon, 0);

  f.proveedor.sesion.discount_id = uuid();
  f.proveedor.sesion.discount_amount = 4400;
  await api.webhook(...f.evento('order.paid', f.pago()));
  assert.equal((await api.estado(compra)).estado, 'esperando_pago');

  f.proveedor.sesion.discount_id = null;
  f.proveedor.sesion.discount_amount = 0;
  await api.webhook(...f.evento('order.paid', f.pago()));
  assert.equal((await api.estado(compra)).estado, 'licencia_generada');
});
