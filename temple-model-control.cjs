'use strict';
// Per-app runtime adapter. Prompts, responses and provider keys never enter telemetry.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {AsyncLocalStorage}=require('node:async_hooks');
const scope=new AsyncLocalStorage();let settings={appId:'',environment:null},cache={at:0,policy:{bindings:{}}},storePromise;
const pending=new Set();
function configure(value){settings={...settings,...value};return module.exports}
function environment(){return settings.environment||process.env.TEMPLE_CONTROL_ENVIRONMENT||(['production','deploy-preview','branch-deploy'].includes(process.env.CONTEXT)?(process.env.CONTEXT==='production'?'production':'preview'):'local')}
function home(){return process.env.TEMPLE_CONTROL_HOME||path.join(process.env.LOCALAPPDATA||path.join(os.homedir(),'.local','share'),'TempleControl')}
async function storage(event){
 if(environment()==='local')return null;
 if(event){try{const blobs=require('@netlify/blobs');if(blobs.connectLambda)blobs.connectLambda(event)}catch(_){}}
 if(!storePromise)storePromise=Promise.resolve().then(()=>require('@netlify/blobs').getStore({name:'temple-model-control-'+environment()})).catch(e=>{storePromise=null;throw e});
 return storePromise;
}
async function policy(){
 const started=Date.now();if(started-cache.at<15000)return {policy:cache.policy,ms:0};
 try{
  const read=environment()==='local'?Promise.resolve().then(()=>JSON.parse(fs.readFileSync(path.join(home(),'policies',settings.appId+'.json'),'utf8'))):storage().then(s=>s.get('policy',{type:'json'}));
  const p=await Promise.race([read,new Promise((_,reject)=>setTimeout(()=>reject(Error('policy timeout')),500))]);
  if(p&&typeof p.bindings==='object')cache={at:Date.now(),policy:p};else cache.at=Date.now();
 }catch(_){cache.at=Date.now()}
 return {policy:cache.policy,ms:Date.now()-started};
}
function isProvider(url){try{return /(^|\.)(api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|api\.x\.ai|openrouter\.ai)$/.test(new URL(url).hostname)||new URL(url).port==='11434'}catch(_){return false}}
function provider(url){return url.includes('anthropic')?'Anthropic':url.includes('googleapis')?'Google':url.includes('11434')?'Ollama':url.includes('x.ai')?'xAI':url.includes('openrouter')?'OpenRouter':'OpenAI'}
function controls(body,binding,url){
 const next={...body,model:binding.model};
 if(provider(url)==='OpenAI'){
  const isResponses=new URL(url).pathname.endsWith('/responses'),effort=binding.effort||'none';
  if(/^gpt-(?:5|6)/.test(binding.model)){
   if(isResponses){next.reasoning={...(body.reasoning||{}),effort}}
   else {next.reasoning_effort=effort;if(next.max_tokens!==undefined){next.max_completion_tokens=next.max_tokens;delete next.max_tokens}}
   // Sampling settings from earlier models are incompatible with many reasoning configurations.
   if(effort!=='none'){delete next.temperature;delete next.top_p;delete next.logprobs;delete next.top_logprobs}
   if(/^gpt-6\.1-(?:sol|terra)/.test(binding.model)&&!isResponses&&body.tools?.length)throw Error('This model requires the Responses API for tools. Choose a Chat Completions-compatible model for this workload.');
  }else {delete next.reasoning_effort;delete next.reasoning;if(next.max_completion_tokens!==undefined){next.max_tokens=next.max_completion_tokens;delete next.max_completion_tokens}}
 }
 return next;
}
async function prepare(role,body,url){
 const p=await policy(),original=body.model,textGeneration=/\/(chat\/completions|responses|messages)$/.test(new URL(url).pathname),b=p.policy.bindings[role+'::'+original]||p.policy.bindings[role]||p.policy.bindings[provider(url)+'::'+original]||(textGeneration&&provider(url)==='OpenAI'?p.policy.bindings['text:*']:null);
 return {body:b?controls(body,b,url):body,original,revision:p.policy.revision||null,policy_ms:p.ms};
}
function tokenUsage(data){
 const u=data?.usage||data?.message?.usage||data?.usageMetadata;if(!u)return {};
 return {input_tokens:u.input_tokens??u.prompt_tokens??u.promptTokenCount??null,output_tokens:u.output_tokens??u.completion_tokens??u.candidatesTokenCount??null,cached_tokens:u.input_tokens_details?.cached_tokens??u.prompt_tokens_details?.cached_tokens??u.cache_read_input_tokens??u.cachedContentTokenCount??0};
}
function remember(promise){pending.add(promise);promise.catch(()=>{}).finally(()=>pending.delete(promise));return promise}
async function record(event){
 const clean={id:crypto.randomUUID(),at:new Date().toISOString(),...event};
 try{
  if(environment()==='local'){
   const dir=path.join(home(),'events',settings.appId);fs.mkdirSync(dir,{recursive:true,mode:0o700});fs.writeFileSync(path.join(dir,clean.at.replace(/:/g,'-')+'_'+clean.id+'.json'),JSON.stringify(clean),{mode:0o600});
  }else{
   const s=await storage();await s.setJSON('events/'+clean.at+'_'+clean.id,clean);
  }
 }catch(_){/* Observation cannot make a successful user request fail. */}
}
async function trackedFetch(role,input,init={},originalFetch=globalThis.fetch){
 const url=typeof input==='string'?input:input.url||String(input);
 if(!isProvider(url))return originalFetch(input,init);
 let body;
 try{const raw=init.body??(input instanceof Request?await input.clone().text():null);body=typeof raw==='string'?JSON.parse(raw):null;if(!body||typeof body.model!=='string')return originalFetch(input,init)}catch(_){return originalFetch(input,init)}
 const prepared=await prepare(role,body,url),started=Date.now();let response;
 const headers=new Headers(init.headers||input.headers||{});headers.delete('content-length');
 try{response=await originalFetch(input,{...init,headers,body:JSON.stringify(prepared.body)})}
 catch(e){remember(record({role,model:prepared.body.model,original_model:prepared.original,provider:provider(url),endpoint:new URL(url).pathname,at:new Date(started).toISOString(),duration_ms:Date.now()-started,status:0,error_class:e?.name||'NetworkError',revision:prepared.revision,policy_ms:prepared.policy_ms,stream:Boolean(body.stream),kind:'runtime'}));throw e}
 let recorded=false,tail='',firstByte=null;const decoder=new TextDecoder();let usage={},actualModel=prepared.body.model;
 const finish=()=>{if(recorded)return;recorded=true;
  try{const parsed=JSON.parse(tail);usage=tokenUsage(parsed);actualModel=parsed.model||actualModel}catch(_){for(const line of tail.split('\n')){if(line.startsWith('data: ')){try{const chunk=JSON.parse(line.slice(6));const u=tokenUsage(chunk);if(u.input_tokens!==undefined)usage=u;actualModel=chunk.model||chunk.response?.model||actualModel}catch(_){}}}}
  remember(record({role,model:actualModel,original_model:prepared.original,provider:provider(url),endpoint:new URL(url).pathname,at:new Date(started).toISOString(),duration_ms:Date.now()-started,first_byte_ms:firstByte,...usage,status:response.status,error_class:response.ok?null:'ProviderHTTPError',revision:prepared.revision,policy_ms:prepared.policy_ms,stream:Boolean(body.stream),kind:'runtime'}));
 };
 if(!response.body){finish();return response}
 if(!response.body.getReader){
  const clone=response.clone?.();if(clone?.body?.[Symbol.asyncIterator])remember((async()=>{try{for await(const chunk of clone.body){if(firstByte===null)firstByte=Date.now()-started;tail=(tail+Buffer.from(chunk).toString()).slice(-262144)}}finally{finish()}})());else finish();
  return response;
 }
 const reader=response.body.getReader();const stream=new ReadableStream({
  async pull(controller){try{const chunk=await reader.read();if(chunk.done){finish();controller.close();return}if(firstByte===null)firstByte=Date.now()-started;tail=(tail+decoder.decode(chunk.value,{stream:true})).slice(-262144);controller.enqueue(chunk.value)}catch(e){finish();controller.error(e)}},
  async cancel(reason){try{await reader.cancel(reason)}finally{finish()}}
 });
 const wrapped=new Response(stream,{status:response.status,statusText:response.statusText,headers:response.headers});
 for(const key of ['url','redirected','type'])try{Object.defineProperty(wrapped,key,{value:response[key]})}catch(_){}
 return wrapped;
}
async function sdk(role,owner,method,...args){
 const body=args[0];if(!body||typeof body.model!=='string')return Reflect.apply(owner[method],owner,args);
 const category=role.includes('responses')?'responses':role.includes('embeddings')?'embeddings':'chat/completions',url='https://api.openai.com/v1/'+category;
 const p=await prepare(role,body,url),started=Date.now();
 try{
  const result=await Reflect.apply(owner[method],owner,[p.body,...args.slice(1)]);
  if(result?.[Symbol.asyncIterator]){
   const observed=async function*(){let usage={},actual=p.body.model;try{for await(const item of result){usage={...usage,...tokenUsage(item)};actual=item.model||actual;yield item}}finally{remember(record({role,model:actual,original_model:p.original,provider:'OpenAI',endpoint:category,duration_ms:Date.now()-started,...usage,status:200,revision:p.revision,policy_ms:p.policy_ms,stream:true,kind:'runtime'}))}};
   return new Proxy(result,{get(target,key){if(key===Symbol.asyncIterator)return observed;const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value}});
  }
  remember(record({role,model:result.model||p.body.model,original_model:p.original,provider:'OpenAI',endpoint:category,duration_ms:Date.now()-started,...tokenUsage(result),status:200,revision:p.revision,policy_ms:p.policy_ms,stream:false,kind:'runtime'}));return result;
 }catch(e){remember(record({role,model:p.body.model,original_model:p.original,provider:'OpenAI',endpoint:category,duration_ms:Date.now()-started,status:e.status||0,error_class:e.name||'ProviderError',revision:p.revision,policy_ms:p.policy_ms,kind:'runtime'}));throw e}
}
function axios(role,client){return new Proxy(client,{get(target,key){if(!['post','request','put'].includes(key))return typeof target[key]==='function'?target[key].bind(target):target[key];return async(...args)=>{
 const config=key==='request'?args[0]:{url:args[0],data:args[1],...(args[2]||{})};if(!isProvider(config.url)||!config.data?.model)return target[key](...args);
 const p=await prepare(role,config.data,config.url),started=Date.now();try{const r=key==='request'?await target.request({...config,data:p.body}):await target[key](args[0],p.body,args[2]);remember(record({role,model:r.data?.model||p.body.model,original_model:p.original,provider:provider(config.url),endpoint:new URL(config.url).pathname,duration_ms:Date.now()-started,...tokenUsage(r.data),status:r.status,revision:p.revision,policy_ms:p.policy_ms,kind:'runtime'}));return r}catch(e){remember(record({role,model:p.body.model,original_model:p.original,provider:provider(config.url),duration_ms:Date.now()-started,status:e.response?.status||0,error_class:e.name||'ProviderError',revision:p.revision,kind:'runtime'}));throw e}
 }}})}
async function flush(){if(pending.size)await Promise.race([Promise.allSettled([...pending]),new Promise(resolve=>setTimeout(resolve,600))])}
function client(role,owner){return new Proxy(owner,{get(target,key){if(['create','parse'].includes(key))return (...args)=>sdk(role,target,key,...args);const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value}})}
function nodeRequest(role,client,options,callback){
 const url=typeof options==='string'?options:options instanceof URL?options.toString():`${options.protocol||'https:'}//${options.hostname||options.host}${options.path||'/'}`;
 if(!isProvider(url)||typeof callback!=='function')return client.request(options,callback);
 const {Writable}=require('node:stream');let actual,chunks=[],timer;
 const request=new Writable({write(chunk,encoding,done){chunks.push(Buffer.from(chunk));done()},final(done){
  (async()=>{
   let raw=Buffer.concat(chunks),body;chunks=[];try{body=JSON.parse(raw.toString())}catch(_){}
   const p=body?.model?await prepare(role,body,url):null;if(p)raw=Buffer.from(JSON.stringify(p.body));
   const changed=typeof options==='object'&&!(options instanceof URL)?{...options,headers:{...options.headers,'Content-Length':raw.length}}:options;
   const started=Date.now();actual=client.request(changed,response=>{
    if(p){let text='';response.on('data',chunk=>{text=(text+chunk.toString()).slice(-262144)});response.on('end',()=>{
     let result;try{result=JSON.parse(text)}catch(_){}
     remember(record({role,model:result?.model||p.body.model,original_model:p.original,provider:provider(url),endpoint:new URL(url).pathname,duration_ms:Date.now()-started,...tokenUsage(result||{}),status:response.statusCode,revision:p.revision,policy_ms:p.policy_ms,kind:'runtime'}));
    })}
    callback(response);
   });actual.on('error',e=>request.destroy(e));if(timer)actual.setTimeout(...timer);actual.end(raw);done();
  })().catch(done);
 }});
 request.abort=()=>{actual?.destroy();request.destroy()};request.setTimeout=(...args)=>{timer=args;actual?.setTimeout(...args);return request};return request;
}
function wrap(handler){return async function(...args){
 const event=args[0],context=args[1];try{await storage(event)}catch(_){}
 const writeInstallation=async()=>{try{const s=await storage();if(s)await s.setJSON('installation',{version:2,app_id:settings.appId,environment:environment(),at:new Date().toISOString(),deploy_id:process.env.DEPLOY_ID||null})}catch(_){}};
 const result=await scope.run({},()=>handler.apply(this,args));
 if(context?.waitUntil){context.waitUntil(flush())}else {await flush()}
 return result;
}}
async function status(event){
 const s=await storage(event);let latest;
 if(s){latest=await s.get('policy',{type:'json'});if(latest)cache={at:Date.now(),policy:latest}}
 else latest=(await policy()).policy;
 return {version:2,app_id:settings.appId,environment:environment(),revision:latest?.revision||null,storage_verified:true,ready:true,capabilities:['model_scope_v1','native_https_v1','bound_fetch_v1']};
}
module.exports={configure,fetch:trackedFetch,fetchWith:(role,client,input,init)=>trackedFetch(role,input,init,client),sdk,client,axios,nodeRequest,wrap,flush,status,_controls:controls,_tokenUsage:tokenUsage,_prepare:prepare};
