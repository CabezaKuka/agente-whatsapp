'use strict';
const { createPrivateKey, createPublicKey, sign } = require('node:crypto');
const { normalizarCodigo, normalizarNombre } = require('./licencias');

function crearFirmador(pem, publica) {
  const valor = (pem || '').trim();
  const privado = createPrivateKey(
    (valor.includes('BEGIN') ? valor : Buffer.from(valor, 'base64').toString('utf8')).replace(/\\n/g, '\n'));
  const clave = createPublicKey(privado).export({ format: 'jwk' });
  if (clave.crv !== 'Ed25519' || Buffer.from(clave.x, 'base64url').toString('base64') !== publica) {
    throw new Error('Las claves de SignForge no forman un par Ed25519.');
  }
  return (nombre, codigo, ahora = Date.now()) => {
    const bytesNombre = Buffer.from(normalizarNombre(nombre));
    if (!bytesNombre.length || bytesNombre.length > 80) throw new Error('Nombre inválido.');
    const fecha = Buffer.alloc(2);
    const dias = Math.floor((ahora - 4 * 60 * 60 * 1000 - Date.UTC(2020, 0, 1)) / 86400000);
    fecha.writeUInt16BE(dias);
    const datos = Buffer.concat([
      Buffer.from([1]), Buffer.from(normalizarCodigo(codigo).replace(/-/g, ''), 'ascii'), fecha, bytesNombre,
    ]);
    return 'SFG1-' + Buffer.concat([datos, sign(null, datos, privado)]).toString('base64url');
  };
}

module.exports = { crearFirmador };
