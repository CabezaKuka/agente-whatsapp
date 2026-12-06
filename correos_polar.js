
'use strict';

const HORA = 60 * 60 * 1000;
const REINTENTOS = [60000, 300000, 1800000, 2 * HORA, 4 * HORA, 8 * HORA];
const CORREO = /^[^\s<>,@]+@[^\s<>,@]+\.[^\s<>,@]+$/;

function migrarCorreosPolar(db) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS polar_correos (' +
    'orden_id TEXT PRIMARY KEY REFERENCES polar_ordenes(id), remitente TEXT NOT NULL, responder_a TEXT, ' +
    "estado TEXT NOT NULL DEFAULT 'pendiente', intentos INTEGER NOT NULL DEFAULT 0, " +
    'siguiente INTEGER NOT NULL, primer_intento INTEGER, aceptado INTEGER, error TEXT); ' +
    'CREATE INDEX IF NOT EXISTS polar_correos_pendientes ON polar_correos(estado, siguiente)'
  );
}

function crearCorreosPolar({ db, env, ahora, registrar, fetchCorreo = fetch }) {
  const apiKey = env.RESEND_API_KEY?.trim();
  const remitente = env.POLAR_EMAIL_FROM?.trim();
  const responder = env.POLAR_EMAIL_REPLY_TO?.trim() || null;
  const direccion = remitente?.match(/^[^<>\r\n]+<([^<>]+)>$/)?.[1] || remitente;
  const activo = env.POLAR_EMAIL_ENABLED === 'true' && Boolean(apiKey) &&
    CORREO.test(direccion || '') && !/[\r\n]/.test(remitente) && (!responder || CORREO.test(responder));
  if (env.POLAR_EMAIL_ENABLED === 'true' && !activo) registrar('[Polar] correo_sin_configurar');

  function encolar({ id, polar_discount_id: descuento }, email) {
    // Las compras privadas de prueba no envían correos reales.
    if (!activo || descuento || typeof email !== 'string' || email.length > 254 || !CORREO.test(email)) return;
    db.prepare('INSERT INTO polar_correos (orden_id, remitente, responder_a, siguiente) VALUES (?,?,?,?) ' +
      'ON CONFLICT(orden_id) DO NOTHING').run(id, remitente, responder, ahora());
  }

  function cerrar(id, estado, motivo = null) {
    db.prepare('UPDATE polar_correos SET estado=?, error=?, aceptado=? WHERE orden_id=?')
      .run(estado, motivo, estado === 'aceptado' ? ahora() : null, id);
    if (estado === 'error') registrar('[Polar] correo_' + motivo);
  }

  async function enviar(orden) {
    const signforge = orden.producto === 'signforge_pro';
    const producto = signforge ? 'SignForge' : 'optiMAX';
    const plan = signforge ? 'SignForge Pro' : 'optiMAX PRO';
    const texto = [
      'Hola ' + orden.cliente + ',',
      '',
      'Tu compra de ' + plan + ' se confirmó. Guardá esta clave de respaldo:',
      '',
      orden.clave,
      '',
      'Código de esta PC: ' + orden.codigo_dispositivo,
      '',
      'Si necesitás activarla manualmente, abrí ' + producto + ' en esa PC, entrá en ' +
        (signforge ? 'Activar Pro, pegá la clave y pulsá Activar clave.' : 'Activar PRO, pegá la clave y pulsá Activar.'),
      'Si ya estás en PRO, podés guardar este correo para usarlo más adelante.',
      '',
      'GMSoftware · ' + producto,
    ].join('\n');
    const r = await fetchCorreo('https://api.resend.com/emails', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: 'Bearer ' + apiKey,
        'Content-Type': 'application/json',
        'Idempotency-Key': (signforge ? 'signforge-licencia/' : 'optimax-licencia/') + orden.orden_id,
      },
      body: JSON.stringify({
        from: orden.remitente,
        to: [orden.email],
        subject: 'Tu licencia de ' + plan,
        text: texto,
        ...(orden.responder_a ? { reply_to: orden.responder_a } : {}),
      }),
    });
    return r.status;
  }

  let procesando = false;
  async function procesar() {
    if (!activo || procesando) return;
    procesando = true;
    try {
      const correos = db.prepare(
        'SELECT c.*, o.producto, o.cliente, o.email, o.codigo_dispositivo, o.estado AS orden_estado, ' +
        'COALESCE(l.clave, s.clave) AS clave ' +
        'FROM polar_correos c JOIN polar_ordenes o ON o.id=c.orden_id ' +
        'LEFT JOIN licencias l ON l.id=o.licencia_id LEFT JOIN polar_signforge_licencias s ON s.orden_id=o.id ' +
        "WHERE c.estado='pendiente' AND c.siguiente<=? AND (l.clave IS NOT NULL OR s.clave IS NOT NULL) " +
        'ORDER BY c.siguiente LIMIT 5'
      ).all(ahora());

      for (const correo of correos) {
        if (correo.orden_estado === 'reembolsada') {
          cerrar(correo.orden_id, 'omitido');
          continue;
        }
        const primerIntento = correo.primer_intento ?? ahora();
        // El servicio garantiza idempotencia durante 24 horas. Se deja margen antes de vencer.
        if (ahora() - primerIntento >= 20 * HORA) {
          cerrar(correo.orden_id, 'error', 'ventana_vencida');
          continue;
        }
        db.prepare('UPDATE polar_correos SET primer_intento=?, intentos=intentos+1 WHERE orden_id=?')
          .run(primerIntento, correo.orden_id);
        let estado;
        try {
          estado = await enviar(correo);
        } catch {
          estado = 503;
        }
        if (estado >= 200 && estado < 300) {
          cerrar(correo.orden_id, 'aceptado');
        } else if (estado >= 500 || [408, 409, 429].includes(estado)) {
          const demora = REINTENTOS[Math.min(correo.intentos, REINTENTOS.length - 1)];
          db.prepare('UPDATE polar_correos SET siguiente=? WHERE orden_id=?')
            .run(Math.min(ahora() + demora, primerIntento + 20 * HORA), correo.orden_id);
        } else {
          cerrar(correo.orden_id, 'error', 'rechazado');
        }
      }
    } finally {
      procesando = false;
    }
  }

  function iniciar() {
    if (!activo) return;
    const turno = () => procesar().catch(() => registrar('[Polar] correo_error_interno'));
    turno();
    setInterval(turno, 30000).unref();
  }

  return { encolar, procesar, iniciar };
}

module.exports = { crearCorreosPolar, migrarCorreosPolar };
