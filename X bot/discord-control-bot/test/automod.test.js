import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { Bot } from '../src/bot.js';
import { Store } from '../src/storage.js';
import { ApiError, Rest } from '../src/discord/rest.js';
import { autoModCommand, commands } from '../src/commands.js';
import { rules, payload, limits } from '../src/services/automod-rules.js';

const home='100000000000000011', other='100000000000000012', me='100000000000000013';
const admin='100000000000000014', stranger='100000000000000015';
const base={ guild_id:other, application_id:me, app_permissions:'32', member:{user:{id:admin},permissions:'32'} };
let seq=200000000000000000n;
const id=()=>String(seq++);
const slash=(name,args={})=>({...base,id:id(),type:2,data:{name:'automod',options:[
  {type:1,name,options:Object.entries(args).map(([name,value])=>({name,value}))}
]}});
const click=(response,index=0)=>({...base,id:id(),type:3,data:{custom_id:response.components[0].components[index].custom_id}});
const entry=(rule,creator_id=me)=>({...structuredClone(payload(rule)),creator_id,guild_id:other,id:id()});
function fixture(t) {
  const store=new Store(':memory:',home);
  t.after(()=>store.close());
  const calls=[],list=[];
  const api={async send(method,path,data){
    calls.push({method,path,data});
    if(path.startsWith('/applications/')) return {};
    assert.ok(path.startsWith('/guilds/'+other+'/auto-moderation/rules'));
    if(method==='GET') return structuredClone(list);
    if(method==='POST') {
      const saved={...structuredClone(data),creator_id:me,id:id(),guild_id:other};
      list.push(saved);
      return saved;
    }
    if(method==='PATCH') {
      const item=list.find(r=>path.endsWith('/'+r.id));
      assert.deepEqual(Object.keys(data),['enabled']);
      return Object.assign(item,data);
    }
    assert.fail('Unexpected method '+method);
  }};
  const bot=new Bot(store,api,{online:true});
  bot.userId=me;
  const run=i=>bot.handle(i);
  return {bot,list,calls,api,run};
}

test('home commands remain local, global guild-only AutoMod registration never writes server rules',async t=>{
  const {bot,calls,run}=fixture(t);
  bot.event('READY',{application:{id:me},user:{id:me},guilds:[{id:home},{id:other}]});
  bot.event('GUILD_CREATE',{id:other});
  bot.tick();
  await setImmediate();
  assert.deepEqual(calls,[
    {method:'PUT',path:'/applications/'+me+'/guilds/'+home+'/commands',data:commands},
    {method:'POST',path:'/applications/'+me+'/commands',data:autoModCommand}
  ]);
  assert.deepEqual(autoModCommand.contexts,[0]);
  assert.deepEqual(autoModCommand.integration_types,[0]);
  assert.equal(autoModCommand.default_member_permissions,'32');
  for(const {name} of commands) assert.match(await run({...base,type:2,data:{name}}),/different server/);
  for(const custom_id of ['tk:open','enter','panel:list','draft:x:publish']) {
    assert.match(await run({...base,type:3,data:{custom_id}}),/different server/);
  }
  assert.equal(calls.length,2);
});

test('AutoMod checks manager, bot permissions, user identity and guild on every request',async t=>{
  const {run,calls}=fixture(t);
  const setup=slash('setup',{pack:'standard'});
  for(const patch of [{guild_id:null},{member:{user:{id:admin},permissions:'0'}},{app_permissions:'0'}]){
    assert.match(await run({...setup,...patch}),/Manage Server/);
  }
  assert.equal(calls.length,0);
  const approve=click(await run(setup));
  assert.match(await run({...approve,guild_id:home}),/someone else/);
  assert.match(await run({...approve,member:{user:{id:stranger},permissions:'8'}}),/someone else/);
  assert.match(await run({...approve,member:{user:{id:admin},permissions:'0'}}),/Manage Server/);
  assert.equal(calls.length,1);
});

test('standard preview, explicit enable, repeat setup and replay are safe',async t=>{
  const {run,list,calls}=fixture(t);
  const p=await run(slash('setup',{pack:'standard'}));
  assert.match(p.content,/including your own/);
  assert.equal(p.components[0].components[0].label,'Enable 6 rules');
  assert.equal(list.length,0);
  assert.match(await run(click(p)),/enabled: 6/);
  assert.deepEqual(list.map(r=>r.trigger_type),[3,1,4,5,1,1]);
  assert.ok(list.every(r=>r.enabled && r.actions[0].type===1 && r.event_type===1));
  assert.equal(list[3].trigger_metadata.mention_total_limit,5);
  assert.match(await run(click(p)),/expired/);
  assert.match(await run(slash('setup',{pack:'standard'})),/No new/);
  assert.equal(calls.filter(c=>c.method==='POST').length,6);
  assert.match(await run(slash('status')),/Enabled: 6/);
});

test('extended rules fit native limits, profile restriction requires confirmation',async t=>{
  const {run,list}=fixture(t);
  await run(click(await run(slash('setup',{pack:'standard'}))));
  const p=await run(slash('setup'));
  assert.match(p.content,/restrict text and voice/);
  assert.match(await run(click(p)),/enabled: 4/);
  for(const [type,n] of limits) assert.equal(list.filter(r=>r.trigger_type===type).length,n);
  const profile=list.at(-1);
  assert.equal(profile.event_type,2);
  assert.deepEqual(profile.actions,[{type:4}]);
  for(const r of list) {
    for(const word of r.trigger_metadata?.keyword_filter??[]) assert.ok(word.length<=60);
    for(const pattern of r.trigger_metadata?.regex_patterns??[]) assert.ok(pattern.length<=260);
  }
});

test('filters recognize common invites and impersonation links without flagging normal platform URLs',()=>{
  const regex=i=>new RegExp(rules[i].metadata.regex_patterns[0].replace('(?i)',''),'i');
  for(const url of ['https://Discord.gg/abc','discord.com/invite/example','discordapp.com/invite/test']) assert.ok(regex(1).test(url));
  for(const url of ['steamcornmunity.com','disc0rd-nitro.xyz']) assert.ok(regex(4).test(url));
  for(const url of ['discord.com/channels','steamcommunity.com','discord.gift/xyz','store.steampowered.com']){
    assert.ok(!regex(1).test(url) && !regex(4).test(url));
  }
});

test('existing rules are preserved, including paused rules, full slots and renamed duplicates',async t=>{
  const {run,list}=fixture(t);
  const paused={...entry(rules[3]),enabled:false};
  list.push({...entry(rules[0],stranger),name:'Other spam'},paused,entry(rules[2],stranger),
    {...entry(rules[1],stranger),name:'Server invites'});
  const original=structuredClone(list);
  const p=await run(slash('setup',{pack:'standard'}));
  for(const text of ['no free slot','paused','name in use','similar filter exists']) assert.ok(p.content.includes(text));
  assert.match(await run(click(p)),/enabled: 2/);
  assert.deepEqual(list.slice(0,4),original);
  assert.match(await run(slash('toggle',{rule:'language',enabled:false})),/unique/);
  assert.match(await run(slash('toggle',{rule:'mentions',enabled:true})),/enabled/);
  assert.equal(paused.enabled,true);
  assert.match(await run(slash('toggle',{rule:'mentions',enabled:false})),/paused/);
  assert.equal(paused.enabled,false);
});

test('cancel and expired prompts cannot create rules',async t=>{
  const {run,bot,list}=fixture(t);
  const preview=await run(slash('setup',{pack:'standard'}));
  assert.match(await run(click(preview,1)),/cancelled/);
  assert.match(await run(click(preview)),/expired/);
  const next=await run(slash('setup',{pack:'standard'}));
  bot.autoMod.sweep(Date.now()+301000);
  assert.match(await run(click(next)),/expired/);
  assert.equal(list.length,0);
});

test('slot changes during preview and racing clicks do not duplicate rules',async t=>{
  const {run,list}=fixture(t);
  const p=await run(slash('setup',{pack:'invites'}));
  const q=await run(slash('setup',{pack:'invites'}));
  const results=await Promise.all([run(click(p)),run(click(q))]);
  assert.ok(results.some(s=>s.includes('busy')));
  assert.equal(list.length,1);
  assert.match(await run(click(q)),/skipped/);
  const r=await run(slash('setup',{pack:'spam'}));
  list.push(entry(rules[0],stranger));
  assert.match(await run(click(r)),/enabled: 0/);
  assert.equal(list.length,2);
});

test('server mismatch fails closed, forbidden access and rejected rules have actionable results',async t=>{
  const {run,api,list}=fixture(t);
  const send=api.send;
  api.send=async()=>[{...entry(rules[0]),guild_id:home}];
  assert.match(await run(slash('setup',{pack:'standard'})),/Cannot verify/);
  api.send=async()=>{throw new ApiError(403,50013);};
  assert.match(await run(slash('status')),/Manage Server/);
  api.send=async(m,p,d)=>{
    if(m==='POST'&&d.trigger_type===3)throw new ApiError(400,50035);
    if(m==='POST'&&d.trigger_type===4)throw new ApiError(503);
    return send(m,p,d);
  };
  const result=await run(click(await run(slash('setup',{pack:'standard'}))));
  assert.match(result,/rejected/);
  assert.match(result,/Stopped/);
  assert.equal(list.length,1);
  api.send=send;
  assert.match(await run(click(await run(slash('setup',{pack:'standard'})))),/enabled: 5/);
  assert.equal(list.length,6);
});

test('gateway delivers private previews and replies through real REST serialization',async t=>{
  const {bot}=fixture(t);
  const calls=[];
  const rest=new Rest('fake',async (url,init)=>{
    calls.push([url,init.method,init.body && JSON.parse(init.body)]);
    if(url.endsWith('/callback')) return new Response(null,{status:204});
    if(url.endsWith('/auto-moderation/rules')) {
      if(init.method==='GET')return Response.json([]);
      return Response.json(entry(rules[3]));
    }
    return Response.json({id:id()});
  });
  bot.api=bot.autoMod.api=rest;
  await bot.event('INTERACTION_CREATE',{...slash('setup',{pack:'mentions'}),token:'mock'});
  assert.equal(calls[0][2].data.flags,64);
  assert.ok(calls[1][0].endsWith('/guilds/'+other+'/auto-moderation/rules'));
  const preview=calls[2][2];
  await bot.event('INTERACTION_CREATE',{...click(preview),token:'mock'});
  assert.deepEqual(calls[3][2],{type:6}); // replace original private preview
  assert.deepEqual(calls[6][2].components,[]);
  assert.deepEqual(calls[5][2],payload(rules[3]));
  assert.match(calls[6][2].content,/enabled: 1/);
});

test('default setup in ten simulated guilds creates 100 scoped rules, status aggregates only at home',async t=>{
  const {bot,api,run}=fixture(t);
  const guilds = [home,other,...Array.from({length:8},()=>id())];
  const db = new Map(guilds.map(g=>[g,[]]));
  bot.event('READY',{application:{id:me},user:{id:me},guilds:guilds.map(id=>({id}))});
  let reads=0;
  api.send=async(method,path,data)=>{
    const [,guild_id]=path.match(/^\/guilds\/(\d+)\/auto-moderation\/rules$/);
    const list=db.get(guild_id);
    if(method==='GET') { reads++; return structuredClone(list); }
    assert.equal(method,'POST');
    assert.ok(list.filter(r=>r.trigger_type===data.trigger_type).length<limits.get(data.trigger_type));
    const record={...structuredClone(data),guild_id,id:id(),creator_id:me};
    list.push(record);
    return record;
  };
  for(const guild_id of guilds) {
    const p=await run({...slash('setup'),guild_id});
    assert.ok(p.content.length<=2000);
    assert.match(p.content,/restrict text and voice/);
    assert.equal(p.components[0].components[0].label,'Enable 10 rules');
    assert.equal(db.get(guild_id).length,0);
    assert.match(await run({...click(p),guild_id}),/enabled: 10/);
    assert.match(await run({...slash('setup'),guild_id}),/No new rules/);
    assert.equal(db.get(guild_id).length,10);
  }
  reads=0;
  const local=await run(slash('status'));
  assert.doesNotMatch(local,/100|Servers checked/);
  assert.equal(reads,1);
  const query={...slash('status'),guild_id:home};
  const result=await run(query);
  assert.match(result,/100 \/ 100 · Enabled: 100/);
  assert.match(result,/Servers checked: 10 \/ 10/);
  assert.equal(reads,11);
  assert.ok(!result.includes(other));
  assert.match(await run(query),/cached/);
  bot.event('GUILD_DELETE',{id:other});
  assert.match(await run(query),/90 \/ 100/);
});

test('progress excludes third-party rules and reports paused and unreadable servers separately',async t=>{
  const {bot,api,run}=fixture(t);
  bot.event('READY',{application:{id:me},user:{id:me},guilds:[{id:home},{id:other}]});
  api.send=async(method,path)=>{
    assert.equal(method,'GET');
    if(path.includes(other)) throw new ApiError(403);
    return [{...entry(rules[0]),guild_id:home,enabled:false},{...entry(rules[2],stranger),guild_id:home}];
  };
  const result=await run({...slash('status'),guild_id:home});
  assert.match(result,/1 \/ 100 · Enabled: 0/);
  assert.match(result,/Partial count/);
  assert.match(result,/1 \/ 2/);
});

test('all custom keywords use English and the Discord command stays within schema limits',()=>{
  for (const item of rules) {
    for (const term of item.metadata?.keyword_filter ?? []) assert.match(term,/^[a-z *]+$/i);
  }
  function validate(spec){
    assert.ok(spec.description.length<=100);
    assert.ok(spec.name.length<=32);
    assert.ok((spec.choices??[]).length<=25);
    for(const child of spec.options??[])validate(child);
  }
  validate(autoModCommand);
});

test('an incomplete or repeated create response never inflates the AutoMod count',async t=>{
  const {run,api}=fixture(t);
  const fixed=id();
  const preview=await run(slash('setup'));
  api.send=async method=>method==='GET'?[]:{id:fixed,enabled:true};
  assert.match(await run(click(preview)),/enabled: 0/);
  const second=await run(slash('setup'));
  api.send=async(method,path,data)=>method==='GET'?[]:{...data,guild_id:other,creator_id:me,id:fixed};
  const result=await run(click(second));
  assert.match(result,/enabled: 1\*\*/);
  assert.match(result,/Stopped/);
});

test('malformed lists and inconsistent toggle responses fail closed',async t=>{
  const {run,api}=fixture(t);
  const item=entry(rules[1]);
  api.send=async()=>[item,item];
  assert.match(await run(slash('setup')),/Cannot verify/);
  api.send=async()=>[{id:id(),guild_id:other}];
  assert.match(await run(slash('setup')),/Cannot verify/);
  api.send=async method=>method==='GET'?[item]:{...item,guild_id:home,enabled:false};
  assert.match(await run(slash('toggle',{rule:'invites',enabled:false})),/unconfirmed/);
});

test('home totals use fresh local data and retry unreadable servers without waiting for cache expiry',async t=>{
  const {run,bot,api}=fixture(t);
  bot.event('READY',{application:{id:me},user:{id:me},guilds:[{id:home},{id:other}]});
  const local=[];
  let deny=true, reads=0;
  api.send=async(method,path)=>{
    if(path.includes(home)) return local;
    reads++;
    if(deny) throw new ApiError(403);
    return [entry(rules[0])];
  };
  const status=()=>run({...slash('status'),guild_id:home});
  assert.match(await status(),/Partial count/);
  deny=false;
  assert.match(await status(),/1 \/ 100/);
  local.push({...entry(rules[0]),guild_id:home});
  const updated=await status();
  assert.match(updated,/2 \/ 100/);
  assert.match(updated,/Enabled: 2/);
  assert.equal(reads,2);
});

test('concurrent changes invalidate an in-flight external progress reading',async t=>{
  const {run,bot,api}=fixture(t);
  bot.event('READY',{application:{id:me},user:{id:me},guilds:[{id:home},{id:other}]});
  const send=api.send;
  const started=Promise.withResolvers(), resume=Promise.withResolvers();
  let pause=true;
  api.send=async(method,path,data)=>{
    if(path.includes(home))return [];
    if(pause){
      pause=false;
      started.resolve();
      await resume.promise;
      return [];
    }
    return send(method,path,data);
  };
  const status=()=>run({...slash('status'),guild_id:home});
  const first=status();
  await started.promise;
  await run(click(await run(slash('setup',{pack:'spam'}))));
  resume.resolve();
  assert.match(await first,/Partial count/);
  assert.match(await status(),/1 \/ 100/);
});
