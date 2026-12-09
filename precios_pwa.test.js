'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const licP = require('./licencias_pwa');

test('precios: por defecto 200 Bs y 20 USDT', () => {
  assert.deepEqual(licP.precios({}), { bs: '200 Bs', usdt: '20 USDT' });
});

test('precios: PRECIO_BS y el USDT sale del precio de Polar (centavos)', () => {
  assert.deepEqual(licP.precios({ PRECIO_BS: '299', POLAR_PWA_PRICE_MINOR: '2500' }), { bs: '299 Bs', usdt: '25 USDT' });
  assert.deepEqual(licP.precios({ PRECIO_BS: '99,5', POLAR_PWA_PRICE_MINOR: '1999' }), { bs: '99,50 Bs', usdt: '19,99 USDT' });
});

test('precios: sin variable de Polar usa PRECIO_USDT; valores inválidos vuelven al defecto', () => {
  assert.equal(licP.precios({ PRECIO_USDT: '30' }).usdt, '30 USDT');
  assert.deepEqual(licP.precios({ PRECIO_BS: 'abc', PRECIO_USDT: '-3', POLAR_PWA_PRICE_MINOR: 'x' }), { bs: '200 Bs', usdt: '20 USDT' });
});

test('METODOS_PAGO: el texto del aviso sigue las variables y «polar» no es forma de pago manual', () => {
  const antes = { b: process.env.PRECIO_BS, p: process.env.POLAR_PWA_PRICE_MINOR };
  process.env.PRECIO_BS = '310'; process.env.POLAR_PWA_PRICE_MINOR = '2200';
  try {
    assert.equal(licP.METODOS_PAGO.qr, 'QR bancario · 310 Bs');
    assert.equal(licP.METODOS_PAGO.trc20, 'USDT TRC-20 · 22 USDT');
    assert.equal(licP.METODOS_PAGO.polar, undefined);
  } finally {
    for (const [k, v] of [['PRECIO_BS', antes.b], ['POLAR_PWA_PRICE_MINOR', antes.p]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
