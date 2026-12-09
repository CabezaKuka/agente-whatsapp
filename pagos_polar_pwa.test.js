'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createHmac, generateKeyPairSync, randomBytes, randomUUID } = require('node:crypto');
const express = require('express');
const licP = require('./licencias_pwa');
const { crearServicioPolarPwa, instalarPolarPwa } = require('./pagos_polar_pwa');

const uuid = () => randomUUID();
const CODIGO = 'ABCD-EFGH-2345';

function armar(t, opciones = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const almacen = licP.almacenMemoria();
  const secreto = randomBytes(32);
  const env = {
    POLAR_ENVIRONMENT: 'production', POLAR_ACCESS_TOKEN: 'mock', POLAR_PWA_ENABLED: 'true',
    POLAR_PWA_PRODUCT_ID: uuid(), POLAR_PWA_PRICE_MINOR: '2000', POLAR_PWA_CURRENCY: 'usd',
    POLAR_PWA_WEBHOOK_SECRET: 'whsec_' + secreto.toString('base64'),
    ...opciones,
  };
  const organization = uuid();
  const idPrecio = uuid();
  const proveedor = {
    pedidos: [], rechazar: null, sesiones: new Map(), lista: [], estadoSesion: null,
    fecha: Date.parse('2026-12-10T15:00:00Z'),
  };
  const avisos = [];

  async function fetchPolar(url, req) {
    assert.equal(new URL(url).origin, 'https://api.polar.sh');
    assert.equal(req.redirect, 'error');
    if (req.method === 'POST') {
      proveedor.pedidos.push(JSON.parse(req.body));
      if (proveedor.rechazar) return new Response('{}', { status: proveedor.rechazar });
      const b = JSON.parse(req.body);
      const sesion = {
        id: uuid(), url: 'https://polar.sh/checkout/polar_c_mock', status: 'open',
        expires_at: new Date(proveedor.fecha + 3600000).toISOString(), metadata: b.metadata,
        product_id: b.products[0], product_price_id: idPrecio, product: { is_recurring: false },
        allow_discount_codes: b.allow_discount_codes, currency: b.currency, discount_id: null,
        organization_id: organization, amount: Number(env.POLAR_PWA_PRICE_MINOR), discount_amount: 0,
        tax_amount: null, net_amount: Number(env.POLAR_PWA_PRICE_MINOR),
        total_amount: Number(env.POLAR_PWA_PRICE_MINOR),
      };
      proveedor.sesiones.set(sesion.id, sesion);
      return Response.json(sesion, { status: 201 });
    }
    if (url.includes('/orders/')) return Response.json({ items: proveedor.lista, pagination: { max_page: 1 } });
    const sesion = proveedor.sesiones.get(url.split('/').at(-1));
    return sesion ? Response.json(sesion) : new Response('{}', { status: 404 });
  }

  const servicio = (config = env) => crearServicioPolarPwa({
    db, almacen, env: config, fetchPolar, ahora: () => proveedor.fecha, registrar: () => {},
    licenciasListas: () => true, avisar: texto => avisos.push(texto),
  });

  function pago(sesion, { email = 'Cliente@Example.com', impuesto = 0, ...campos } = {}) {
    sesion.status = 'succeeded';
    sesion.tax_behavior = 'exclusive';
    sesion.tax_amount = impuesto;
    sesion.total_amount = sesion.net_amount + impuesto;
    return {
      id: uuid(), checkout_id: sesion.id, status: 'paid', paid: true, currency: sesion.currency,
      product_id: sesion.product_id, metadata: sesion.metadata, discount_id: null,
      customer: { id: uuid(), organization_id: organization, email, name: 'Cliente Ejemplo' },
      items: [{ product_price_id: idPrecio }], subtotal_amount: sesion.amount, discount_amount: 0,
      net_amount: sesion.net_amount, total_amount: sesion.total_amount, tax_amount: impuesto, ...campos,
    };
  }

  function evento(type, data, opciones = {}) {
    const id = uuid();
    const fecha = String(Math.floor(proveedor.fecha / 1000));
    const raw = Buffer.from(JSON.stringify({ type, data }) + '\n');
    const llave = opciones.invalido ? 'otra' : secreto;
    const hmac = createHmac('sha256', llave).update(id + '.' + fecha + '.').update(raw).digest('base64');
    return [raw, { 'webhook-id': id, 'webhook-timestamp': fecha, 'webhook-signature': 'v1,' + hmac }];
  }

  return { servicio, db, almacen, proveedor, env, pago, evento, avisos, organization };
}

async function comprar(c, svc, codigo = CODIGO) {
  const r = await svc.checkout({ codigo });
  const sesion = [...c.proveedor.sesiones.values()].at(-1);
  return { r, sesion };
}

test('disponible: apagado, mal configurado o sin licencias → false; todo bien → precio', t => {
  assert.deepEqual(armar(t, { POLAR_PWA_ENABLED: 'false' }).servicio().disponible(), { disponible: false });
  assert.deepEqual(armar(t, { POLAR_PWA_PRODUCT_ID: 'x' }).servicio().disponible(), { disponible: false });
  assert.deepEqual(armar(t, { POLAR_PWA_WEBHOOK_SECRET: '' }).servicio().disponible(), { disponible: false });
  const c = armar(t);
  assert.deepEqual(crearServicioPolarPwa({ db: c.db, almacen: c.almacen, env: c.env, licenciasListas: () => false })
    .disponible(), { disponible: false });
  assert.deepEqual(c.servicio().disponible(), { disponible: true, precio: '20 USD' });
});

test('checkout: apagado se rechaza; código inválido se rechaza; no se llama a Polar', async t => {
  const c = armar(t, { POLAR_PWA_ENABLED: 'false' });
  await assert.rejects(c.servicio().checkout({ codigo: CODIGO }), { message: 'tarjeta_no_disponible', estado: 403 });
  const d = armar(t);
  await assert.rejects(d.servicio().checkout({ codigo: 'zzz' }), { message: 'codigo_invalido' });
  assert.equal(c.proveedor.pedidos.length + d.proveedor.pedidos.length, 0);
});

test('checkout: crea orden «polar», pide a Polar con la metadata y devuelve la URL; repetir reutiliza', async t => {
  const c = armar(t);
  const svc = c.servicio();
  const { r, sesion } = await comprar(c, svc);
  assert.equal(r.checkout_url, 'https://polar.sh/checkout/polar_c_mock');
  assert.match(r.token, /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
  const orden = c.almacen.ordenPorToken(r.token);
  assert.equal(orden.metodo, 'polar');
  assert.equal(orden.estado, 'esperando');
  assert.deepEqual(c.proveedor.pedidos[0], {
    products: [c.env.POLAR_PWA_PRODUCT_ID], currency: 'usd', allow_discount_codes: false, allow_trial: false,
    metadata: { pwa_orden: String(orden.id) }, success_url: 'https://app.optimax.lat/?pago=ok',
  });
  assert.equal(sesion.metadata.pwa_orden, String(orden.id));
  const otra = await svc.checkout({ codigo: CODIGO });
  assert.equal(otra.token, r.token);
  assert.equal(c.proveedor.pedidos.length, 1);
});

test('checkout: si Polar falla o responde otro precio, la orden se cierra y nadie recibe URL', async t => {
  const c = armar(t);
  c.proveedor.rechazar = 500;
  await assert.rejects(c.servicio().checkout({ codigo: CODIGO }), { estado: 503 });
  assert.equal(c.almacen.ordenEsperando(CODIGO, 'polar'), null);
  assert.equal(c.almacen.orden(licP.idOrden ? 1001 : 1001).estado, 'rechazada');
  const d = armar(t, { POLAR_PWA_PRICE_MINOR: '2000' });
  const svc = crearServicioPolarPwa({
    db: d.db, almacen: d.almacen, env: d.env, ahora: () => d.proveedor.fecha, registrar: () => {},
    licenciasListas: () => true,
    fetchPolar: async (url, req) => {
      const r = await (await fetchMock(d, url, req)).json();
      return Response.json({ ...r, amount: 1 }, { status: 201 });
    },
  });
  await assert.rejects(svc.checkout({ codigo: CODIGO }), { message: 'polar_precio_o_checkout_invalido' });
});
function fetchMock(c, url, req) {
  const b = JSON.parse(req.body);
  return Promise.resolve(Response.json({
    id: uuid(), url: 'https://polar.sh/checkout/polar_c_mock', status: 'open',
    expires_at: new Date(c.proveedor.fecha + 3600000).toISOString(), metadata: b.metadata,
    product_id: b.products[0], product_price_id: uuid(), product: { is_recurring: false },
    allow_discount_codes: false, currency: 'usd', discount_id: null, organization_id: uuid(), amount: 2000,
    discount_amount: 0, net_amount: 2000, total_amount: 2000, tax_amount: null,
  }));
}

test('webhook: firma inválida → 401 y no pasa nada', async t => {
  const c = armar(t);
  const svc = c.servicio();
  const { sesion } = await comprar(c, svc);
  const [raw, headers] = c.evento('order.paid', c.pago(sesion), { invalido: true });
  await assert.rejects(svc.webhook(raw, headers), { message: 'firma_invalida', estado: 401 });
  assert.equal(c.almacen.contarCuentas?.() ?? 0, 0);
});

test('order.paid: aprueba sola, crea la cuenta por email, anota el equipo y avisa al dueño', async t => {
  const c = armar(t);
  const svc = c.servicio();
  const { r, sesion } = await comprar(c, svc);
  await svc.webhook(...c.evento('order.paid', c.pago(sesion)));
  const orden = c.almacen.ordenPorToken(r.token);
  assert.equal(orden.estado, 'aprobada');
  assert.equal(orden.numero, 'email:cliente@example.com');
  assert.equal(c.almacen.cuenta('email:cliente@example.com').nombre, 'Cliente Ejemplo');
  assert.equal(c.almacen.cuentaDeEquipo(CODIGO), 'email:cliente@example.com');
  assert.equal(c.db.prepare('SELECT estado, importe_pagado FROM polar_pwa_ordenes').get().estado, 'pagada');
  await new Promise(r => setImmediate(r));
  assert.equal(c.avisos.length, 1);
  assert.match(c.avisos[0], /cliente@example\.com/);
});

test('order.paid repetido (reintento de Polar) no duplica nada', async t => {
  const c = armar(t);
  const svc = c.servicio();
  const { sesion } = await comprar(c, svc);
  const p = c.pago(sesion);
  await svc.webhook(...c.evento('order.paid', p));
  await svc.webhook(...c.evento('order.paid', p));
  await new Promise(r => setImmediate(r));
  assert.equal(c.avisos.length, 1);
  assert.equal(c.almacen.equipos('email:cliente@example.com').length, 1);
});

test('order.paid con importe distinto al esperado o checkout ajeno: se ignora', async t => {
  const c = armar(t);
  const svc = c.servicio();
  const { r, sesion } = await comprar(c, svc);
  const mala = c.pago(sesion, { subtotal_amount: 100 });
  await svc.webhook(...c.evento('order.paid', mala));
  const ajena = c.pago(sesion, { metadata: { pwa_orden: '9999' } });
  await svc.webhook(...c.evento('order.paid', ajena));
  const otroProducto = c.pago(sesion, { product_id: uuid() });
  await svc.webhook(...c.evento('order.paid', otroProducto));
  assert.equal(c.almacen.ordenPorToken(r.token).estado, 'esperando');
  assert.equal(c.almacen.cuenta('email:cliente@example.com'), null);
});

test('eventos de optiMAX PC / SignForge (sin pwa_orden) se ignoran sin error', async t => {
  const c = armar(t);
  const svc = c.servicio();
  const res = await svc.webhook(...c.evento('order.paid', {
    id: uuid(), metadata: { optimax_orden: '7' }, product_id: uuid(), checkout_id: uuid(), status: 'paid', paid: true,
  }));
  assert.deepEqual(res, { recibido: true });
  await svc.webhook(...c.evento('order.refunded', { id: uuid(), metadata: {}, product_id: uuid() }));
});

test('un mismo email compra en dos equipos: la cuenta se reutiliza (tope de 2 equipos)', async t => {
  const c = armar(t);
  const svc = c.servicio();
  for (const codigo of ['ABCD-EFGH-2345', 'ABCD-EFGH-2346', 'ABCD-EFGH-2347']) {
    const { sesion } = await comprar(c, svc, codigo);
    await svc.webhook(...c.evento('order.paid', c.pago(sesion)));
  }
  const equipos = c.almacen.equipos('email:cliente@example.com').map(e => e.codigo);
  assert.deepEqual(equipos, ['ABCD-EFGH-2346', 'ABCD-EFGH-2347']);
});

test('order.refunded total: se da de baja la cuenta; /estado ya no entrega clave', async t => {
  const c = armar(t);
  const svc = c.servicio();
  const { r, sesion } = await comprar(c, svc);
  const p = c.pago(sesion);
  await svc.webhook(...c.evento('order.paid', p));
  await svc.webhook(...c.evento('order.refunded', { ...p, status: 'refunded' }));
  assert.equal(c.almacen.cuenta('email:cliente@example.com'), null);
  assert.equal(c.almacen.cuentaDeEquipo(CODIGO), null);
  assert.equal(c.db.prepare('SELECT estado FROM polar_pwa_ordenes').get().estado, 'reembolsada');
  assert.equal(c.almacen.ordenPorToken(r.token).estado, 'aprobada');   // la orden queda; sin cuenta → «sin_licencia»
  await new Promise(r => setImmediate(r));
  assert.equal(c.avisos.length, 2);
});

test('reembolso parcial o de una orden no pagada: no toca la licencia', async t => {
  const c = armar(t);
  const svc = c.servicio();
  const { sesion } = await comprar(c, svc);
  const p = c.pago(sesion);
  await svc.webhook(...c.evento('order.refunded', { ...p, status: 'refunded' }));   // todavía no pagada
  await svc.webhook(...c.evento('order.paid', p));
  await svc.webhook(...c.evento('order.refunded', { ...p, status: 'partially_refunded' }));
  assert.ok(c.almacen.cuenta('email:cliente@example.com'));
});

test('reconciliar: sin webhook, el /estado le pregunta a Polar y aprueba (y no más de una vez cada 30 s)', async t => {
  const c = armar(t);
  const svc = c.servicio();
  const { r, sesion } = await comprar(c, svc);
  c.proveedor.lista = [c.pago(sesion)];
  await svc.reconciliarPorToken(r.token);              // dentro de los 30 s de crearse: todavía no consulta
  assert.equal(c.almacen.ordenPorToken(r.token).estado, 'esperando');
  c.proveedor.fecha += 31000;
  await svc.reconciliarPorToken(r.token);
  assert.equal(c.almacen.ordenPorToken(r.token).estado, 'aprobada');
  assert.equal(c.almacen.cuenta('email:cliente@example.com').nombre, 'Cliente Ejemplo');
});

test('reconciliar: checkout vencido sin pagos → la orden se cierra', async t => {
  const c = armar(t);
  const svc = c.servicio();
  const { r, sesion } = await comprar(c, svc);
  sesion.status = 'expired';
  c.proveedor.fecha += 31000;
  await svc.reconciliarPorToken(r.token);
  assert.equal(c.almacen.ordenPorToken(r.token).estado, 'rechazada');
  assert.equal(c.db.prepare('SELECT estado FROM polar_pwa_ordenes').get().estado, 'vencida');
});

test('HTTP: /pwa/polar/disponible, checkout, webhook con cuerpo crudo y /estado delegando en compraEstado', async t => {
  const c = armar(t);
  const svc = c.servicio();
  const app = express();
  let delegado = 0;
  instalarPolarPwa(app, express, svc, () => (req, res) => { delegado++; res.json({ estado: 'x', token: req.body.token }); });
  const servidor = await new Promise(ok => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  t.after(() => servidor.close());
  const base = `http://127.0.0.1:${servidor.address().port}/pwa/polar`;
  const post = (ruta, cuerpo, headers = {}) => fetch(base + ruta, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: Buffer.isBuffer(cuerpo) ? cuerpo : JSON.stringify(cuerpo),
  });

  const d = await (await fetch(base + '/disponible')).json();
  assert.deepEqual(d, { disponible: true, precio: '20 USD' });
  const ch = await post('/checkout', { codigo: CODIGO });
  assert.equal(ch.status, 200);
  const datos = await ch.json();
  assert.equal(datos.checkout_url, 'https://polar.sh/checkout/polar_c_mock');
  assert.equal((await post('/checkout', { codigo: 'mal' })).status, 400);

  const sesion = [...c.proveedor.sesiones.values()].at(-1);
  const [raw, headers] = c.evento('order.paid', c.pago(sesion));
  assert.equal((await post('/webhook', raw, headers)).status, 200);
  const [raw2, headers2] = c.evento('order.paid', c.pago(sesion), { invalido: true });
  assert.equal((await post('/webhook', raw2, headers2)).status, 401);
  assert.equal(c.almacen.ordenPorToken(datos.token).estado, 'aprobada');

  const est = await (await post('/estado', { token: datos.token })).json();
  assert.deepEqual(est, { estado: 'x', token: datos.token });
  assert.equal(delegado, 1);
});
