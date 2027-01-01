// Seahorses Berlin Cloud: private single-install relay (Cloudflare Workers + D1).
// Configure DB, APP_TOKEN, GATEWAY_TOKEN as bindings/secrets. No credentials in source.
const DEVICES = new Set(["dose","mat","ato","ati1","ati2","tester","jebao"]);
const hex = (x,n)=>typeof x==="string"&&x.length===n&&/^[0-9a-f]+$/.test(x);
const commandValid=(verb,value)=>Number.isInteger(value)&&((verb==="light_off"&&value===0)||(verb==="light_brightness"&&value>=1&&value<=100)||(verb==="jebao_mode"&&(value===0||value===1)));
const epoch=()=>Math.floor(Date.now()/1000);
const out=(o,code=200)=>new Response(JSON.stringify(o),{status:code,headers:{"Content-Type":"application/json","Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer"}});
async function equal(a,b){
 if(!hex(a,64)||!hex(b,64))return false;
 const enc=new TextEncoder(),x=new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(a))),y=new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(b)));
 let d=0;for(let i=0;i<x.length;i++)d|=x[i]^y[i];return d===0;
}
async function body(req,limit){
 const m=Number(req.headers.get("content-length")||0);
 if(m>limit)throw Error("body");
 const reader=req.body?.getReader();if(!reader)throw Error("body");
 let count=0,buf=[];for(;;){const {done,value}=await reader.read();if(done)break;count+=value.byteLength;if(count>limit){await reader.cancel();throw Error("body");}buf.push(value);}
 const data=new Uint8Array(count);let p=0;for(const c of buf){data.set(c,p);p+=c.length;}
 return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(data));
}
function validLight(x){
 return x&&Number.isInteger(x.brightness)&&x.brightness>=0&&x.brightness<=255&&Number.isInteger(x.cap)&&x.cap>=0&&x.cap<=255&&["sensor","locked","fan","powerOk"].every(k=>typeof x[k]==="boolean")&&typeof x.temperature==="number"&&Number.isFinite(x.temperature)&&x.temperature>=-55&&x.temperature<=125&&["none","sensor","overheat","pin"].includes(x.fault);
}
function payloadValid(x){
 return x&&x.schema===1&&hex(x.boot,16)&&Number.isInteger(x.fw)&&x.fw>=10&&validLight(x.light)&&(!x.telemetry||(DEVICES.has(x.telemetry.device)&&typeof x.telemetry.ok==="boolean"&&(!x.telemetry.ok||x.telemetry.data&&typeof x.telemetry.data==="object")&&JSON.stringify(x.telemetry).length<=2300))&&(!x.result||(hex(x.result.id,32)&&["ok","abgelehnt","temperaturschutz","abgelaufen_oder_update","angefordert"].includes(x.result.code)));
}
// Energy values are device-reported only with explicit W/kWh unit fields.
// All models and ADC conversion are estimates; never turn missing data into zero.
const PROFILES={
 litho:{name:"Lithophane",tank:"Andere",idle:2,max:10,avg:null}, 
 dose:{name:"ReefDose 4",tank:"Armatus 500",idle:1,max:10,avg:1.5},
 mat:{name:"ReefMat 500",tank:"Armatus 500",idle:1,max:10,avg:1.5},
 ato:{name:"ReefATO+",tank:"Armatus 500",idle:1,max:10,avg:1.5},
 ati1:{name:"ATI Straton 1",tank:"Armatus 500",idle:2,max:165,avg:null},
 ati2:{name:"ATI Straton 2",tank:"Armatus 500",idle:2,max:165,avg:null},
 jebao:{name:"Jebao AL-150",tank:"Yasha 60",idle:2,max:150,avg:null},
 khkeeper:{name:"KH Keeper Plus",tank:"Armatus 500",idle:0.5,max:4,avg:1},
 tester:{name:"MultiTester",tank:"Armatus 500",idle:1,max:15,avg:null}
};
const DDL=[
 "CREATE TABLE IF NOT EXISTS energy_profile(device TEXT PRIMARY KEY, payload TEXT NOT NULL)",
 "CREATE TABLE IF NOT EXISTS energy_last(device TEXT PRIMARY KEY, seen INTEGER NOT NULL, boot TEXT NOT NULL, watts REAL, kind TEXT, counter REAL, day TEXT)",
 "CREATE TABLE IF NOT EXISTS energy_day(device TEXT NOT NULL, day TEXT NOT NULL, wh REAL NOT NULL, seconds INTEGER NOT NULL, estimated INTEGER NOT NULL, PRIMARY KEY(device,day))",
 "CREATE TABLE IF NOT EXISTS energy_counter(device TEXT NOT NULL, day TEXT NOT NULL, seen INTEGER NOT NULL, kwh REAL NOT NULL, PRIMARY KEY(device,day))",
 "CREATE TABLE IF NOT EXISTS kh_latest(id INTEGER PRIMARY KEY CHECK(id=1), measured INTEGER NOT NULL, synced INTEGER NOT NULL, kh REAL NOT NULL)"
];
let schemaReady=false;
async function ensureEnergy(db){if(!schemaReady){await db.batch(DDL.map(s=>db.prepare(s)));schemaReady=true;}}
const validNumber=(x,min=0,max=2000)=>typeof x==="number"&&Number.isFinite(x)&&x>=min&&x<=max;
const berlin = new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Berlin",year:"numeric",month:"2-digit",day:"2-digit"});
function dayOf(t){const p=Object.fromEntries(berlin.formatToParts(new Date(t*1000)).map(x=>[x.type,x.value]));return p.year+"-"+p.month+"-"+p.day;}
function dateBack(day,n){const d=new Date(day+"T12:00:00Z");d.setUTCDate(d.getUTCDate()-n);return d.toISOString().slice(0,10);}
function midnightBetween(a,b){const d=dayOf(a);while(b-a>1){let m=Math.floor((a+b)/2);if(dayOf(m)===d)a=m;else b=m;}return b;}
function estimate(id,x,p){
 if(!x)return null;
 for(const k of ["power_w","power_watts"])if(validNumber(x[k]))return {w:x[k],kind:"device"};
 let w=null;
 if(id==="ati1"||id==="ati2"){if(validNumber(x.adc,0,12000))w=x.adc*0.1875;}
 else if(id==="jebao"&&typeof x.switch==="boolean"&&Array.isArray(x.channels)&&x.channels.length===6&&x.channels.every(v=>validNumber(v,0,100))){w=x.switch?p.idle+(p.max-p.idle)*x.channels.reduce((a,b)=>a+b,0)/600:p.idle;}
 else if(id==="litho"&&validNumber(x.brightness,0,255))w=p.idle+(p.max-p.idle)*Math.min(x.brightness,x.cap??255)/255;
 else if(id==="mat"&&typeof x.is_advancing==="boolean")w=x.is_advancing?p.max:p.idle;
 else if(id==="ato"&&typeof x.is_pump_on==="boolean")w=x.is_pump_on?p.max:p.idle;
 // ReefDose is_active may mean the schedule, not the motor; use adjustable average.
 if(w===null&&validNumber(p.avg))w=p.avg;
 return validNumber(w)?{w,kind:"estimate"}:null;
}
async function profiles(db){const p=JSON.parse(JSON.stringify(PROFILES));for(const row of (await db.prepare("SELECT device,payload FROM energy_profile").all()).results){if(Object.hasOwn(p,row.device))Object.assign(p[row.device],JSON.parse(row.payload));}return p;}
function slices(a,b){if(b<=a)return [];if(dayOf(a)===dayOf(b-1))return [{day:dayOf(a),seconds:b-a,start:a,end:b}];const m=midnightBetween(a,b);return slices(a,m).concat(slices(m,b));}
async function energySample(db,id,x,boot,now,p){
 if(!Object.hasOwn(PROFILES,id))return;
 const value=estimate(id,x,p);const counter=x&&validNumber(x.energy_today_kwh,0,1000)?x.energy_today_kwh:null;
 const last=await db.prepare("SELECT * FROM energy_last WHERE device=?").bind(id).first();
 const day=dayOf(now), stm=[];
 // Cap coverage gaps; do not assume power across missing/offline periods, or reboots.
 if(last&&last.boot===boot&&now>last.seen&&now-last.seen<=180&&last.watts!==null&&value!==null){
   const dur=now-last.seen;
   for(const seg of slices(last.seen,now)){
    const a=last.watts+(value.w-last.watts)*(seg.start-last.seen)/dur,b=last.watts+(value.w-last.watts)*(seg.end-last.seen)/dur;
    stm.push(db.prepare("INSERT INTO energy_day(device,day,wh,seconds,estimated) VALUES(?,?,?,?,?) ON CONFLICT(device,day) DO UPDATE SET wh=wh+excluded.wh,seconds=seconds+excluded.seconds,estimated=MAX(estimated,excluded.estimated)").bind(id,seg.day,(a+b)*seg.seconds/7200,seg.seconds,value.kind==="estimate"||last.kind==="estimate"?1:0));
   }
 }
 if(counter!==null)stm.push(db.prepare("INSERT INTO energy_counter(device,day,seen,kwh) VALUES(?,?,?,?) ON CONFLICT(device,day) DO UPDATE SET seen=excluded.seen,kwh=excluded.kwh WHERE excluded.seen>=energy_counter.seen").bind(id,day,now,counter));
 stm.push(db.prepare("INSERT INTO energy_last(device,seen,boot,watts,kind,counter,day) VALUES(?,?,?,?,?,?,?) ON CONFLICT(device) DO UPDATE SET seen=excluded.seen,boot=excluded.boot,watts=excluded.watts,kind=excluded.kind,counter=excluded.counter,day=excluded.day WHERE excluded.seen>=energy_last.seen").bind(id,now,boot,value?.w??null,value?.kind??null,counter,day));
 await db.batch(stm);
}
async function sampleHeartbeat(db,x,now){
 await ensureEnergy(db);const p=await profiles(db);
 await energySample(db,"litho",x.light,x.boot,now,p.litho);
 if(x.telemetry&&Object.hasOwn(PROFILES,x.telemetry.device))await energySample(db,x.telemetry.device,x.telemetry.ok?x.telemetry.data:null,x.boot,now,p[x.telemetry.device]);
 const kh=await db.prepare("SELECT synced FROM kh_latest WHERE id=1").first();if(kh&&now-kh.synced<86400)await energySample(db,"khkeeper",{},x.boot,now,p.khkeeper);
}
async function energyStatus(db,now){
 await ensureEnergy(db);const p=await profiles(db),today=dayOf(now);
 const d=(await db.prepare("SELECT device,day,wh,seconds,estimated FROM energy_day WHERE day>=?").bind(dateBack(today,364)).all()).results;
 const counters=(await db.prepare("SELECT device,day,seen,kwh FROM energy_counter WHERE day>=?").bind(dateBack(today,364)).all()).results;
 const last=(await db.prepare("SELECT * FROM energy_last").all()).results;
 const kh=await db.prepare("SELECT measured,synced,kh FROM kh_latest WHERE id=1").first();
 const rows=Object.keys(p).map(id=>{
  const l=last.find(x=>x.device===id),r=d.filter(x=>x.device===id);
  const day=r.find(x=>x.day===today),fresh=l&&now-l.seen<=180, c=counters.filter(x=>x.device===id), counter=c.find(x=>x.day===today);
  const sum=n=>{const values=new Map(r.filter(x=>x.day>=dateBack(today,n-1)).map(x=>[x.day,x.wh/1000]));for(const x of c)if(x.day>=dateBack(today,n-1))values.set(x.day,x.kwh);return values.size?[...values.values()].reduce((a,b)=>a+b,0):null;};
  let watts=fresh?l.watts:null,kind=fresh?l.kind:null;
  // KH Keeper has only a phone-synced measurement. Estimate its standing draw only
  // if its owner supplied a profile and today's local sync confirms availability.
  if(id==="khkeeper"&&kh&&dayOf(kh.synced)===today&&validNumber(p[id].avg)){watts=p[id].avg;kind="estimate";}
  return {id,...p[id],watts,kind,seen:l?.seen??(id==="khkeeper"?kh?.synced:null),todayKwh:counter?counter.kwh:day?day.wh/1000:null,todaySeen:counter?.seen??(day?l?.seen:null),todayKind:counter?"device":day?day.estimated?"estimate":"integrated":null,seconds:day?.seconds??0,weekKwh:sum(7),monthKwh:sum(30),yearKwh:sum(365)};
 });
 return {day:today,rows,kh:kh||null};
}

export default {async fetch(req,env){
 try {
  const url=new URL(req.url),path=url.pathname,now=epoch();
  if(req.method==="GET"&&path==="/")return out({service:"Seahorses Berlin Cloud",schema:1,version:17});
  if(!env.DB||!hex(env.APP_TOKEN,64)||!hex(env.GATEWAY_TOKEN,64)||env.APP_TOKEN===env.GATEWAY_TOKEN)return out({error:"not_configured"},503);
  const token=(req.headers.get("authorization")||"").replace(/^Bearer /,"");
  const isGateway=path==="/v1/gateway";
  if(!await equal(token,isGateway?env.GATEWAY_TOKEN:env.APP_TOKEN))return out({error:"unauthorized"},401);
  if(isGateway&&req.method==="POST"){
   const x=await body(req,3500);if(!payloadValid(x))return out({error:"invalid_gateway"},400);
   const payload=JSON.stringify({fw:x.fw,light:x.light});
   const list=[env.DB.prepare("DELETE FROM telemetry WHERE NOT EXISTS(SELECT 1 FROM gateway WHERE id=1 AND boot=?)").bind(x.boot),env.DB.prepare("INSERT INTO gateway(id,boot,seen,payload) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET boot=excluded.boot,seen=excluded.seen,payload=excluded.payload").bind(x.boot,now,payload)];
   if(x.telemetry)list.push(env.DB.prepare("INSERT INTO telemetry(device,seen,payload) VALUES(?,?,?) ON CONFLICT(device) DO UPDATE SET seen=excluded.seen,payload=excluded.payload").bind(x.telemetry.device,now,JSON.stringify(x.telemetry.ok?{ok:true,data:x.telemetry.data}:{ok:false})));
   if(x.result)list.push(env.DB.prepare("UPDATE command SET state='done',result=? WHERE id=? AND boot=? AND state='claimed'").bind(x.result.code,x.result.id,x.boot));
   // Remove obsolete results, never requeue a claimed operation. All commands are scoped to one boot.
   list.push(env.DB.prepare("DELETE FROM command WHERE created < ?").bind(now-86400));
   await env.DB.batch(list);
   // Energy failure must not block existing heartbeat/command processing.
   try{await sampleHeartbeat(env.DB,x,now);}catch(_){}
   const command=await env.DB.prepare("UPDATE command SET state='claimed' WHERE id=(SELECT id FROM command WHERE state='pending' AND boot=? AND expires>=? ORDER BY created LIMIT 1) AND state='pending' RETURNING id,boot,verb,value,expires").bind(x.boot,now).first();
   return out({ok:true,command:command||null});
  }
  if(path==="/v1/status"&&req.method==="GET"){
   const g=await env.DB.prepare("SELECT boot,seen,payload FROM gateway WHERE id=1").first();
   const t=await env.DB.prepare("SELECT device,seen,payload FROM telemetry").all();
   const last=await env.DB.prepare("SELECT id,verb,value,state,result,expires FROM command ORDER BY created DESC,rowid DESC LIMIT 1").first();
   let energy=null;try{energy=await energyStatus(env.DB,now);}catch(_){}
   return out({now,gateway:g?{boot:g.boot,seen:g.seen,online:now-g.seen<=35,...JSON.parse(g.payload)}:null,telemetry:t.results.map(x=>({device:x.device,seen:x.seen,...JSON.parse(x.payload)})),last:last||null,energy});
  }
  if(path==="/v1/kh"&&req.method==="POST"){
   const x=await body(req,400);if(!Number.isInteger(x.measured)||x.measured<1577836800||x.measured>now+90||!validNumber(x.kh,0.01,30))return out({error:"invalid_measurement"},400);
   await ensureEnergy(env.DB);
   await env.DB.batch([env.DB.prepare("INSERT INTO kh_latest(id,measured,synced,kh) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET measured=excluded.measured,synced=excluded.synced,kh=excluded.kh WHERE excluded.measured>=kh_latest.measured").bind(x.measured,now,x.kh)]);
   return out({ok:true});
  }
  if(path==="/v1/energy/profile"&&req.method==="POST"){
   const x=await body(req,700);if(!Object.hasOwn(PROFILES,x.id)||!validNumber(x.idle)||!validNumber(x.max)||x.max<x.idle||!(x.avg===null||validNumber(x.avg))||!["Armatus 500","Yasha 60","Andere"].includes(x.tank))return out({error:"invalid_profile"},400);
   await ensureEnergy(env.DB);await env.DB.batch([env.DB.prepare("INSERT INTO energy_profile(device,payload) VALUES(?,?) ON CONFLICT(device) DO UPDATE SET payload=excluded.payload").bind(x.id,JSON.stringify({idle:x.idle,max:x.max,avg:x.avg,tank:x.tank}))]);return out({ok:true});
  }
  if(path==="/v1/command"&&req.method==="POST"){
   const x=await body(req,700);if(!hex(x.id,32)||!hex(x.boot,16)||!commandValid(x.verb,x.value))return out({error:"invalid_command"},400);
   if(x.verb==="jebao_mode"){
    const state=await env.DB.prepare("SELECT seen,payload FROM telemetry WHERE device='jebao'").first();let d=state?JSON.parse(state.payload):null;
    if(!state||now-state.seen>110||!d?.ok||!d.data||(x.value===1?!(d.data.tested&&d.data.gatewayMode===0&&d.data.mode===6&&d.data.switch):!(d.data.gatewayMode===1||d.data.gatewayMode===2)))return out({error:"lamp_unavailable_or_test_required"},409);
   }
   // Exact one pending/in-flight command, only if last device heartbeat is fresh.
   const res=await env.DB.prepare("INSERT INTO command(id,boot,verb,value,created,expires,state) SELECT ?,?,?,?,?,?,'pending' WHERE EXISTS(SELECT 1 FROM gateway WHERE id=1 AND boot=? AND seen>=?) AND NOT EXISTS(SELECT 1 FROM command WHERE boot=? AND expires>=? AND state IN ('pending','claimed')) ON CONFLICT(id) DO NOTHING RETURNING id").bind(x.id,x.boot,x.verb,x.value,now,now+35,x.boot,now-30,x.boot,now).first();
   if(!res)return out({error:"offline_or_busy_or_duplicate"},409);
   return out({accepted:true,id:x.id,expires:now+35},202);
  }
  return out({error:"not_found"},404);
 }catch(e){return out({error:"relay_unavailable_or_invalid"},503);}
}};
export {commandValid,validLight,payloadValid,dayOf,slices,estimate};
