'use strict';
const crypto = require('node:crypto');
const EVENTS = ['app_open','module_open','design_generated','pro_click','checkout_open'];
const MODULES = ['','chapa','portones','barras','guillotina'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DAY = 86400000;
const origin = 'https://app.optimax.lat';
const clean = v => typeof v === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(v) ? v : '';
function normalize(e, now = Date.now()) {
  const isUuid=v=>typeof v==='string'&&UUID.test(v);
  if (!e || !EVENTS.includes(e.event) || !isUuid(e.visitor) || !isUuid(e.session) || !isUuid(e.id)) return null;
  const module = MODULES.includes(e.module) ? e.module : '';
  if (['module_open','design_generated'].includes(e.event) && !module) return null;
  let ts = typeof e.at==='string'?Date.parse(e.at):NaN;
  // Si el reloj del dispositivo es incorrecto, usar la hora de recepción.
  if (!Number.isFinite(ts) || ts < now-7*DAY || ts > now+300000) ts=now;
  const entry=e.event==='module_open'&&['landing','navigation','resume'].includes(e.entry)?e.entry:'';
  return [e.id,e.visitor,e.session,e.event,module,new Date(ts).toISOString(),clean(e.source),clean(e.campaign),clean(e.content),['mobile','desktop'].includes(e.device)?e.device:'unknown',entry,clean(e.client_version)];
}
function installAnalytics(app, express, db) {
  db.exec(`CREATE TABLE IF NOT EXISTS analytics_events (
    id TEXT PRIMARY KEY, visitor TEXT NOT NULL, session TEXT NOT NULL, event TEXT NOT NULL,
    module TEXT NOT NULL, at TEXT NOT NULL, source TEXT NOT NULL, campaign TEXT NOT NULL,
    content TEXT NOT NULL, device TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS analytics_at ON analytics_events(at);
  CREATE INDEX IF NOT EXISTS analytics_visitor ON analytics_events(visitor,at);`);
  // Metadatos en tabla separada: no cambia el esquema original y permite volver a v68.
  db.exec("CREATE TABLE IF NOT EXISTS analytics_event_meta (id TEXT PRIMARY KEY, entry TEXT NOT NULL, client_version TEXT NOT NULL)");
  // Reinicio único solicitado al comenzar la medición v70. No afecta otras tablas.
  db.exec("CREATE TABLE IF NOT EXISTS analytics_maintenance (id TEXT PRIMARY KEY, at TEXT NOT NULL)");
  const resetKey='reset-v70-2026-12-12';
  let resetAt;
  function resetAnalytics(onlyOnce=false) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const previous=db.prepare('SELECT at FROM analytics_maintenance WHERE id=?').get(resetKey);
      let at=previous?.at;
      if(!onlyOnce||!previous) {
        db.exec('DELETE FROM analytics_event_meta; DELETE FROM analytics_events;');
        at=new Date().toISOString();
        db.prepare('INSERT INTO analytics_maintenance (id,at) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET at=excluded.at').run(resetKey,at);
      }
      db.exec('COMMIT');
      resetAt=at;
    } catch(err) { db.exec('ROLLBACK'); throw err; }
  }
  resetAnalytics(true);
  const insert=db.prepare('INSERT OR IGNORE INTO analytics_events (id,visitor,session,event,module,at,source,campaign,content,device) VALUES (?,?,?,?,?,?,?,?,?,?)');
  const insertMeta=db.prepare('INSERT OR IGNORE INTO analytics_event_meta (id,entry,client_version) VALUES (?,?,?)');
  const purge=()=>{db.prepare('DELETE FROM analytics_events WHERE at < ?').run(new Date(Date.now()-90*DAY).toISOString());db.prepare('DELETE FROM analytics_event_meta WHERE NOT EXISTS (SELECT 1 FROM analytics_events WHERE analytics_events.id=analytics_event_meta.id)').run();};
  purge(); const timer=setInterval(()=>{try{purge()}catch{}},DAY); timer.unref();
  const router=express.Router();
  const buckets=new Map();
  router.use((req,res,next)=>{
    res.set('Cache-Control','no-store');
    if(req.get('origin')!==origin)return res.sendStatus(403);
    res.set({'Access-Control-Allow-Origin':origin,'Access-Control-Allow-Methods':'POST, OPTIONS','Access-Control-Allow-Headers':'Content-Type','Vary':'Origin'});
    if(req.method==='OPTIONS')return res.sendStatus(204);
    const now=Date.now(), key=req.ip;
    if(buckets.size>=5000)for(const [k,v] of buckets)if(v.until<=now)buckets.delete(k);
    if(!buckets.has(key)&&buckets.size>=5000)return res.sendStatus(429);
    let b=buckets.get(key);if(!b||b.until<=now){b={until:now+60000,n:0};buckets.set(key,b);}
    if(++b.n>120)return res.sendStatus(429);
    next();
  });
  router.post('/events',express.json({limit:'16kb',inflate:false,type:['application/json','text/plain']}), (req,res)=>{
    const items=req.body?.events;
    if(!Array.isArray(items)||!items.length||items.length>20)return res.sendStatus(400);
    const rows=items.map(e=>normalize(e));
    const valid=rows.filter(Boolean);
    const rejected=items.filter((e,i)=>!rows[i]).map(e=>typeof e?.id==='string'?e.id:'').filter(Boolean);
    try{
      for(const row of valid){insert.run(...row.slice(0,10));if(row[10]||row[11])insertMeta.run(row[0],row[10],row[11]);}
      if(valid.length===items.length)return res.sendStatus(204);
      return res.status(valid.length?200:400).json({accepted:valid.map(row=>row[0]),rejected});
    }catch{res.sendStatus(503);}
  });
  router.use((err,req,res,next)=>res.sendStatus(err.status===413?413:400));
  app.use('/api/analytics',router);
  function auth(req,res,next){
    res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer'});
    const user=process.env.ANALYTICS_USER,password=process.env.ANALYTICS_PASSWORD;
    if(!user||!password||password.length<16)return res.status(503).send('Configurar ANALYTICS_USER y ANALYTICS_PASSWORD (mínimo 16 caracteres).');
    const equal=(a,b)=>crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(),crypto.createHash('sha256').update(b).digest());
    let supplied='';try{const h=req.get('authorization')||'';if(h.startsWith('Basic '))supplied=Buffer.from(h.slice(6),'base64').toString('utf8');}catch{}
    if(!equal(supplied,user+':'+password)){res.set('WWW-Authenticate','Basic realm="optiMAX Analytics", charset="UTF-8"');return res.sendStatus(401);}
    next();
  }
  // Reset sólo mediante POST autenticado y originado en el mismo panel; nunca mediante GET.
  const adminOrigin='https://agente-whatsapp-production-7a8e.up.railway.app';
  app.post('/admin/analytics/reset',auth,express.urlencoded({extended:false,limit:'1kb'}),(req,res)=>{
    if(req.get('origin')!==adminOrigin || req.body?.confirm!=='BORRAR')return res.sendStatus(403);
    try { resetAnalytics(); return res.redirect(303,'/admin/analytics?range=today'); }
    catch(err){return res.status(503).send('No se pudieron reiniciar las estadísticas. No se borraron los datos.');}
  });
  const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const localDate=ms=>new Date(ms-4*3600000).toISOString().slice(0,10);
  const validDate=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s+'T00:00:00-04:00'))&&localDate(Date.parse(s+'T00:00:00-04:00'))===s;
  app.get('/admin/analytics',auth,(req,res)=>{
    const now=Date.now(), today=localDate(now), range=['today','yesterday','7','30','custom'].includes(req.query.range)?req.query.range:'7';
    let from=range==='yesterday'?localDate(now-DAY):range==='30'?localDate(now-29*DAY):range==='7'?localDate(now-6*DAY):today;
    let to=range==='yesterday'?from:today;
    if(range==='custom'&&validDate(req.query.from)&&validDate(req.query.to)){from=req.query.from;to=req.query.to;}
    if(from>to||from<localDate(now-90*DAY)||to>today)return res.status(400).send('Período inválido (máximo 90 días).');
    const a=new Date(from+'T00:00:00-04:00').toISOString(), b=new Date(Date.parse(to+'T00:00:00-04:00')+DAY).toISOString();
    const rows=db.prepare("SELECT e.*, COALESCE(m.entry,'') AS entry, COALESCE(m.client_version,'') AS client_version FROM analytics_events e LEFT JOIN analytics_event_meta m ON m.id=e.id WHERE e.at>=? AND e.at<? ORDER BY e.at,e.id").all(a,b);
    const sessions=new Set(rows.map(r=>r.session));
    const starts=new Set(rows.filter(r=>r.event==='app_open').map(r=>r.session));
    const stages=EVENTS.map((event,i)=>i===0?sessions.size:new Set(rows.filter(r=>r.event===event).map(r=>r.session)).size);
    const labels=['Sesiones detectadas','Entraron a un módulo','Utilizaron la herramienta','Interés PRO','Iniciaron pago'];
    const group=(key)=>{const m=new Map();for(const r of rows){const k=key(r);if(!m.has(k))m.set(k,[]);m.get(k).push(r);}return m;};
    const table=(map,heading,modules=false)=>'<table><thead><tr><th>'+heading+'</th><th>'+(modules?'Entradas':'Sesiones')+'</th><th>Utilizaciones</th><th>PRO</th><th>Pago</th></tr></thead><tbody>'+[...map].map(([k,rs])=>'<tr><td>'+esc(k)+'</td><td>'+new Set(rs.filter(r=>!modules||r.event==='module_open'||(k==='Sin módulo'&&r.event==='app_open')).map(r=>r.session)).size+'</td>'+['design_generated','pro_click','checkout_open'].map(e=>'<td>'+new Set(rs.filter(r=>r.event===e).map(r=>r.session)).size+'</td>').join('')+'</tr>').join('')+'</tbody></table>';
    const moduleGroups=group(r=>r.module||'Sin módulo');
    for(const id of MODULES.filter(Boolean))if(!moduleGroups.has(id))moduleGroups.set(id,[]);
    const names={portones:'Rejas y portones',chapa:'Desarrollos de chapa',barras:'Barras y tubos',guillotina:'Guillotina'};
    const namedModules=new Map([...moduleGroups].map(([k,v])=>[names[k]||k,v]));
    const moduleEntries='<table><thead><tr><th>Módulo</th><th>Enlace directo</th><th>Desde la app</th><th>Reanudadas</th><th>Sin dato histórico</th></tr></thead><tbody>'+MODULES.filter(Boolean).map(id=>{
      const entries=rows.filter(r=>r.event==='module_open'&&r.module===id);
      return '<tr><td>'+esc(names[id])+'</td>'+['landing','navigation','resume',''].map(entry=>'<td>'+new Set(entries.filter(r=>(r.entry||'')===entry).map(r=>r.session)).size+'</td>').join('')+'</tr>';
    }).join('')+'</tbody></table>';
    const recent='<table><thead><tr><th>Hora (Bolivia)</th><th>Evento</th><th>Módulo</th><th>Versión</th><th>Origen</th></tr></thead><tbody>'+rows.slice(-30).reverse().map(r=>'<tr><td>'+esc(new Date(Date.parse(r.at)-4*3600000).toISOString().slice(0,19).replace('T',' '))+'</td><td>'+esc(r.event)+'</td><td>'+esc(names[r.module]||r.module||'—')+'</td><td>'+esc(r.client_version||'Anterior')+'</td><td>'+esc([r.source||'directo',r.campaign,r.content].filter(Boolean).join(' / '))+'</td></tr>').join('')+'</tbody></table>';
    const bars=stages.map((n,i)=>'<div class="stage"><b>'+labels[i]+'</b><span>'+n+' · '+(stages[0]?Math.round(n/stages[0]*100):0)+'%</span><div class="track"><i style="width:'+Math.min(100,stages[0]?n/stages[0]*100:0)+'%"></i></div></div>').join('');
    res.type('html').send(`<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="60"><title>optiMAX Analytics</title><style>body{font:15px system-ui;margin:0;background:#171b1e;color:#eee}main{max-width:1000px;margin:auto;padding:20px}h1{color:#ffc857}section{background:#24292d;border:1px solid #394047;border-radius:12px;padding:18px;margin:16px 0;overflow:auto}form,.stats{display:flex;flex-wrap:wrap;gap:12px;align-items:center}input,select,button{font:inherit;padding:8px;background:#30363b;color:#fff;border:1px solid #59636b;border-radius:6px}.stats div{flex:1;min-width:130px}.stats strong{display:block;font-size:30px}.stage{margin:15px 0}.stage span{float:right}.track{clear:both;background:#3a4248;height:14px;border-radius:4px;margin-top:7px}.track i{display:block;height:100%;background:#ffc857;border-radius:4px}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:10px;border-bottom:1px solid #40474d}small{color:#bbb}.reset-form{margin-top:12px}.reset-form button{background:#652d2d;border-color:#a75b5b;color:#fff;cursor:pointer}</style><main><h1>optiMAX Analytics · Taller</h1><form><select name="range">${[['today','Hoy'],['yesterday','Ayer'],['7','7 días'],['30','30 días'],['custom','Personalizado']].map(([v,l])=>'<option value="'+v+'"'+(v===range?' selected':'')+'>'+l+'</option>').join('')}</select><input type="date" name="from" value="${esc(from)}"><input type="date" name="to" value="${esc(to)}"><button>Consultar</button></form><small>Bolivia · actualización automática cada 60 s · retención 90 días · servidor v69 · reinicio: ${esc(new Date(Date.parse(resetAt)-4*3600000).toISOString().slice(0,19).replace('T',' '))} (Bolivia)</small><form class="reset-form" method="post" action="/admin/analytics/reset" onsubmit="return confirm('¿Borrar definitivamente todas las estadísticas? No se eliminarán licencias, pagos ni conversaciones.')"><input type="hidden" name="confirm" value="BORRAR"><button type="submit">Reiniciar estadísticas</button></form><section class="stats"><div>Sesiones<strong>${sessions.size}</strong></div><div>Interés PRO<strong>${stages[3]}</strong></div><div>Inicios de pago<strong>${stages[4]}</strong></div></section><section><h2>Recorrido comercial</h2>${bars}<small>Sesiones con actividad dentro del período; ${sessions.size-starts.size} sin apertura registrada en este período. No exige una secuencia estricta. Pago significa inicio, no venta.</small></section><section><h2>Módulos</h2>${table(namedModules,'Módulo',true)}<small>Entradas: sesiones con module_open. Una utilización por módulo y sesión.</small></section><section><h2>Cómo entraron a los módulos</h2>${moduleEntries}<small>Una sesión puede aparecer en más de un tipo de entrada. Los eventos anteriores a v69 no distinguen el tipo.</small></section><section><h2>Origen y campaña</h2>${table(group(r=>[r.source||'directo',r.campaign,r.content].filter(Boolean).join(' / ')),'Origen')}</section><section><h2>Dispositivos</h2>${table(group(r=>r.device),'Dispositivo')}</section><section><h2>Versión de medición</h2>${table(group(r=>r.client_version||'Anterior'),'Versión')}</section><section><h2>Últimos 30 eventos recibidos</h2>${recent}</section></main></html>`);
  });
}
module.exports={installAnalytics,normalize};
