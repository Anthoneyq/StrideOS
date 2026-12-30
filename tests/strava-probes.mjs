// Runs both Strava server functions against a fake Strava and an in-memory
// database: who may connect, what is saved, repeat syncs, expiry, disconnect.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {stripTypeScriptTypes} from 'node:module';

const read=name=>stripTypeScriptTypes(fs.readFileSync(new URL(`../supabase/functions/${name}`,import.meta.url),'utf8')
  .replace(/^import .*;\n/gm,'').replace('constructor(public code: string, message: string, public status = 502) {\n    super(message);','constructor(code: string, message: string, status = 502) {\n    super(message); this.code=code; this.status=status;')
  .replace(/^export /gm,''));
const shared=read('_shared/strava.ts');
const COACH='coach',ATHLETE='runner',OTHER='stranger';
const run=(id,extra={})=>({id,sport_type:'Run',type:'Run',name:`Run ${id}`,distance:5000,moving_time:1500,start_date:'2026-12-20T13:00:00Z',start_date_local:'2026-12-20T07:00:00Z',average_heartrate:150.4,...extra});

function fixture(){
  const db={athletes:[{id:'a1',coach_id:COACH,athlete_user_id:ATHLETE}],athlete_strava:[],workouts:[]};
  const states=new Map([['good',{user:COACH,athlete:'a1'}]]);
  const strava={activities:[run(1),run(2,{workout_type:1}),run(3,{sport_type:'Ride',type:'Ride'})],scope:'read,activity:read',calls:[],refresh:200,refreshBody:'',list:200,revoke:200,onRefresh:null};
  const table=name=>{
    let op='select',payload,opts,filters=[];
    const hit=r=>filters.every(([k,v])=>r[k]===v);
    const exec=()=>{
      if(op==='delete'){db[name]=db[name].filter(r=>!hit(r));return {error:null};}
      if(op==='update'){db[name].filter(hit).forEach(r=>Object.assign(r,payload));return {error:null};}
      if(op==='upsert'){
        const keys=opts.onConflict.split(','),added=[];
        for(const row of [].concat(payload)){
          const old=db[name].find(r=>keys.every(k=>r[k]===row[k]));
          if(!old){const saved={id:`${name}${db[name].length}`,...row};db[name].push(saved);added.push(saved);}
          else if(!opts.ignoreDuplicates)Object.assign(old,row);
        }
        return {data:added.map(r=>({id:r.id})),error:null};
      }
      return {data:db[name].filter(hit),error:null};
    };
    const b={select:()=>b,eq:(k,v)=>(filters.push([k,v]),b),update:p=>(op='update',payload=p,b),delete:()=>(op='delete',b),upsert:(p,o)=>(op='upsert',payload=p,opts=o,b),
      maybeSingle:async()=>{const row=db[name].find(hit);return {data:row?{...row}:null,error:null};},then:(ok,no)=>Promise.resolve().then(exec).then(ok,no)};
    return b;
  };
  const admin={from:table,auth:{getUser:async jwt=>({data:{user:[COACH,ATHLETE,OTHER].includes(jwt)?{id:jwt}:null}})},
    rpc:async(_n,{link_token,user_id})=>{const s=states.get(link_token);if(!s||s.user!==user_id)return {data:[],error:null};states.delete(link_token);return {data:[{athlete_id:s.athlete,coach_id:COACH}],error:null};}};
  const reply=(body,status=200)=>new Response(typeof body==='string'?body:JSON.stringify(body),{status});
  const fetchStub=async(url,init={})=>{
    url=String(url);strava.calls.push({url,init});
    if(url.endsWith('/oauth/revoke'))return reply('',strava.revoke);
    if(url.endsWith('/oauth/token')){
      const exp=Math.floor(Date.now()/1000)+21600;
      if(init.body.get('grant_type')==='refresh_token'){strava.onRefresh?.();return strava.refresh===200?reply({access_token:'new-access',refresh_token:'new-refresh',expires_at:exp}):reply(strava.refreshBody,strava.refresh);}
      return reply({access_token:'access',refresh_token:'refresh',expires_at:exp,athlete:{id:77},scope:strava.scope});
    }
    if(strava.list!==200)return reply({},strava.list);
    return reply(strava.activities);
  };
  const load=file=>{let handler;const ctx={createClient:()=>admin,fetch:fetchStub,Deno:{env:{get:k=>({APP_BASE_URL:'https://app.invalid',STRAVA_CLIENT_ID:'1',STRAVA_CLIENT_SECRET:'s'})[k]},serve:f=>handler=f},
    Response,Request,URL,URLSearchParams,btoa,console:{error(){}},corsHeaders:{},handleCorsPreflight:()=>null};
    vm.runInNewContext(shared+'\n'+read(file),ctx);return handler;};
  const callback=load('strava-oauth-callback/index.ts'),sync=load('strava-sync-activities/index.ts');
  const post=async(handler,who,body)=>{const r=await handler(new Request('https://fn.invalid/',{method:'POST',headers:who?{Authorization:`Bearer ${who}`}:{},body:JSON.stringify(body)}));return {status:r.status,body:await r.json()};};
  return {db,states,strava,back:q=>callback(new Request('https://fn.invalid/?'+q)),
    finish:(who,body={code:'c',state:'good'})=>post(callback,who,body),sync:(who,body={athlete_id:'a1'})=>post(sync,who,body)};
}

{ // Strava's redirect saves nothing and never puts the code in a query string.
  const f=fixture(),r=await f.back('code=abc&state=good&scope=read,activity:read'),to=new URL(r.headers.get('location'));
  assert.equal(r.status,302);assert.equal(to.origin,'https://app.invalid');assert.equal(to.search,'');
  assert.equal(new URLSearchParams(to.hash.slice(1)).get('strava_code'),'abc');
  assert.equal(f.db.athlete_strava.length,0);assert.equal(f.strava.calls.length,0);
  assert.match((await f.back('error=access_denied&state=good')).headers.get('location'),/strava=denied/);
}
{ // Only the person who started the connection can finish it, once.
  const f=fixture();
  assert.equal((await f.finish(null)).status,401);
  assert.equal((await f.finish(OTHER)).status,403);
  assert.equal((await f.finish(COACH,{code:'c',state:'a1'})).status,403); // an athlete id is not a token
  assert.equal(f.strava.calls.length,0);assert.equal(f.db.athlete_strava.length,0);
  const ok=await f.finish(COACH);
  assert.deepEqual(ok.body,{athlete_id:'a1',imported:2});
  assert.equal((await f.finish(COACH)).status,403);
  const [easy,race]=f.db.workouts;
  assert.equal(easy.workout_type,'easy');assert.equal(race.workout_type,'race');
  assert.equal(easy.workout_date,'2026-12-20');assert.equal(easy.workout_start_time,'07:00');
  assert.equal(easy.avg_pace_sec_per_km,300);assert.equal(easy.avg_hr_bpm,150);assert.equal(easy.athlete_notes,'Run 1');
}
{ // Missing activity permission is refused before anything is saved.
  const f=fixture();f.strava.scope='read';
  assert.equal((await f.finish(COACH)).status,400);assert.equal(f.db.athlete_strava.length,0);
}
{ // Repeat syncs add only new runs and keep the coach's edits.
  const f=fixture();await f.finish(COACH);
  f.db.workouts[0].workout_type='tempo';f.db.workouts[0].coach_notes='Good';
  f.strava.activities.push(run(4,{trainer:true}));
  assert.deepEqual((await f.sync(ATHLETE)).body,{imported:1});
  assert.equal(f.db.workouts.length,3);assert.equal(f.db.workouts[0].workout_type,'tempo');assert.equal(f.db.workouts[0].coach_notes,'Good');
  assert.equal(f.db.workouts[2].weather.indoor,true);
  assert.match(f.strava.calls.at(-1).url,/after=\d+/);
  assert.equal((await f.sync(OTHER)).status,403);assert.equal((await f.sync(null)).status,401);
}
{ // Expired token: refresh, survive a racing sync, and tell lost access from our own setup errors.
  const f=fixture();await f.finish(COACH);const link=f.db.athlete_strava[0],expire=()=>{link.expires_at=new Date(0).toISOString();};
  expire();assert.equal((await f.sync(COACH)).status,200);assert.equal(link.refresh_token,'new-refresh');
  expire();f.strava.refresh=400;f.strava.refreshBody='{"errors":[{"resource":"RefreshToken","code":"invalid"}]}';
  f.strava.onRefresh=()=>{link.refresh_token='raced';link.access_token='raced-access';};
  assert.equal((await f.sync(COACH)).status,200);assert.equal(f.strava.calls.at(-1).init.headers.Authorization,'Bearer raced-access');
  f.strava.onRefresh=null;f.strava.refreshBody='{"errors":[{"resource":"Application","code":"invalid"}]}';
  assert.equal((await f.sync(COACH)).body.code,'refresh_failed');assert.equal(f.db.athlete_strava.length,1);
  f.strava.refreshBody='{"errors":[{"resource":"RefreshToken","code":"invalid"}]}';
  assert.equal((await f.sync(COACH)).body.code,'reconnect');assert.equal(f.db.athlete_strava.length,0);
}
{ // Busy Strava keeps the connection; disconnect revokes first, then forgets the tokens.
  const f=fixture();await f.finish(COACH);
  f.strava.list=429;assert.equal((await f.sync(COACH)).body.code,'busy');assert.equal(f.db.athlete_strava.length,1);
  f.strava.revoke=503;assert.equal((await f.sync(COACH,{athlete_id:'a1',action:'disconnect'})).status,502);assert.equal(f.db.athlete_strava.length,1);
  f.strava.revoke=200;assert.deepEqual((await f.sync(COACH,{athlete_id:'a1',action:'disconnect'})).body,{disconnected:true});
  assert.equal(f.db.athlete_strava.length,0);assert.equal(f.db.workouts.length,2);
}
console.log('PASS strava: redirect, ownership, single use, permissions, repeat syncs keep edits, token refresh, lost access, disconnect');
