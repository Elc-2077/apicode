'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Agent = require('../src/agent');
const { openaiAdapter, anthropicAdapter, executeRequest } = require('../src/provider-adapters');
const { REASONING_LEVELS, nextReasoningLevel, normalizeReasoningEffort } = require('../src/reasoning');
const { parsePrintArgs, resolvePrintConfig } = require('../src/print-mode');
const { compatibleRequest } = require('../src/request-compat');

function fixture(t, overrides) {
  const rootDir=fs.mkdtempSync(path.join(os.tmpdir(),'apicode-effort-'));
  t.after(()=>fs.rmSync(rootDir,{recursive:true,force:true,maxRetries:6}));
  return new Agent({
    rootDir, type:'openai', model:'test', baseUrl:'http://127.0.0.1:1', apiKey:'test',
    retry:{retries:0}, agentsMd:{text:'',files:[],chars:0}, memoryEnabled:false,
    hooksEnabled:false, reasoningEffort:'ultra', ...overrides
  });
}
function rejection(param, status=400) {
  return Object.assign(new Error('unsupported '+param),{status,param});
}
function chatChunk(content,finish_reason='stop') {
  return [{choices:[{delta:{content},finish_reason}]}];
}

test('CLI 保留原五个编号，Ultra 和 Persistent 逐档切换，打印模式沿用服务商协议和限制',async()=>{
  assert.deepEqual(REASONING_LEVELS,['off','low','medium','high','xhigh','ultra','persistent']);
  assert.equal(nextReasoningLevel('xhigh'),'ultra');
  assert.equal(nextReasoningLevel('ultra'),'persistent');
  assert.equal(nextReasoningLevel('persistent'),'off');
  assert.equal(normalizeReasoningEffort('Persistent'),'persistent');
  assert.equal(normalizeReasoningEffort('∞'),'persistent');
  const api={name:'custom',apiKey:'test',baseUrl:'http://127.0.0.1:1',model:'fake',protocol:'responses'};
  for (const think of ['ultra','persistent']) {
    const parsed=parsePrintArgs(['-p','hi','--think',think]);
    const {config}=await resolvePrintConfig({...parsed,api:api.name,model:api.model,skills:[],
      savedConfig:{apis:[api],maxAutoContinue:0,maxOutputTokens:3400}});
    assert.equal(config.reasoningEffort,think);
    assert.equal(config.maxAutoContinue,0);
    assert.equal(config.maxOutputTokens,3400);
    assert.equal(config.protocol,'responses');
  }
});

test('OpenAI Chat 对两种高级档位请求 max，服务商明确拒绝时回退并保留用户的选择',async t=>{
  const a=fixture(t);
  const seen=[], notices=[];
  a.client={chat:{completions:{create:async opts=>{
    seen.push(opts.reasoning_effort);
    if (['max','xhigh'].includes(opts.reasoning_effort)) throw rejection('reasoning_effort',422);
    return chatChunk('ok');
  }}}};
  for (const level of ['ultra','persistent','medium']) {
    a.setReasoningEffort(level);
    const r=await executeRequest(a,{onNotice:s=>notices.push(s)},0,openaiAdapter);
    assert.equal(r.result.text,'ok');
    assert.equal(a.reasoningEffort,level);
  }
  assert.deepEqual(seen,['max','xhigh','high','high','medium']);
  assert.match(notices.join(''),/xhigh/);
  assert.match(notices.join(''),/改用 high/);
});

test('与推理无关的错误、认证错误和取消均不触发降档，失败的重试不污染下次请求',async()=>{
  const remembered=new Set();
  for (const error of [rejection('model'),rejection('reasoning_effort',401)]) {
    let count=0;
    await assert.rejects(compatibleRequest(async()=>{count++;throw error;},{reasoning_effort:'max'},remembered),error);
    assert.equal(count,1);
  }
  let count=0;
  await assert.rejects(compatibleRequest(async()=>{count++;throw rejection('reasoning_effort');},
    {reasoning_effort:'max',signal:AbortSignal.abort()},remembered));
  assert.equal(count,1);
  await assert.rejects(compatibleRequest(async opts=>{
    if (opts.reasoning_effort==='max') throw rejection('reasoning_effort');
    throw rejection('model');
  },{reasoning_effort:'max'},remembered));
  assert.equal(remembered.size,0);
});

test('Anthropic 先使用自适应 max，旧接口改用有界预算，不能覆盖显式上限',async t=>{
  const a=fixture(t,{type:'anthropic',model:'claude-sonnet-5-5',maxOutputTokens:48000});
  const options=[];
  a.client={messages:{create:async opts=>{
    options.push(structuredClone({thinking:opts.thinking,output:opts.output_config,total:opts.max_tokens}));
    if (opts.output_config) throw rejection('output_config');
    return {content:[{type:'text',text:'ok'}],stop_reason:'end_turn'};
  }}};
  for (const level of ['ultra','persistent','low']) {
    a.setReasoningEffort(level);
    await executeRequest(a,{},0,anthropicAdapter);
  }
  assert.deepEqual(options[0].thinking,{type:'adaptive'});
  assert.equal(options[0].output.effort,'max');
  assert.deepEqual(options.slice(1).map(o=>o.thinking.budget_tokens),[24576,32768,1024]);
  assert.ok(options.slice(1).every(o=>!o.output && o.thinking.budget_tokens<o.total && o.total<=48000));
  a.setReasoningEffort('persistent');
  a._autoMaxTokensCap=4096;
  await executeRequest(a,{},0,anthropicAdapter);
  assert.equal(options.at(-1).thinking.budget_tokens,3072);
});

test('Persistent 在切档、分叉和显式次数设置下保持有界，正常完成时不额外发请求',async t=>{
  const a=fixture(t,{acceptanceGate:false});
  assert.equal(a.maxAutoContinue,5);
  a.setReasoningEffort('persistent');
  assert.equal(a.maxAutoContinue,10);
  assert.equal(a.acceptanceGateMaxNudges,4);
  assert.equal(a.fork().maxAutoContinue,10);
  let count=0;
  a.client={chat:{completions:{create:async opts=>{
    assert.equal(opts.reasoning_effort,'max');
    count++;
    return count<8?chatChunk('A','length'):chatChunk('OK');
  }}}};
  assert.equal((await a.run('say OK')).content,'AAAAAAAOK');
  assert.equal(count,8);
  a.setReasoningEffort('high');
  assert.equal(a.maxAutoContinue,5);
  assert.equal(a.acceptanceGateMaxNudges,2);
  const limited=fixture(t,{reasoningEffort:'persistent',maxAutoContinue:0,acceptanceGateMaxNudges:0});
  assert.equal(limited.maxAutoContinue,0);
  assert.equal(limited.acceptanceGateMaxNudges,0);
});

function mockResponses(t,reply) {
  const before=global.fetch;
  t.after(()=>{global.fetch=before;});
  global.fetch=async (url,options)=>{
    assert.match(String(url),/\/v1\/responses$/);
    const events=reply(JSON.parse(options.body));
    if (events instanceof Response) return events;
    return new Response(events.map(x=>'data: '+JSON.stringify(x)+'\n\n').join(''),{headers:{'Content-Type':'text/event-stream'}});
  };
}

test('Responses 对明确的 max_output_tokens 续写并保留历史，服务商不接收本地显示名称',async t=>{
  const a=fixture(t,{protocol:'responses',reasoningEffort:'persistent',maxSteps:1,maxAutoContinue:1});
  const calls=[];
  mockResponses(t,request=>{
    calls.push(request);
    if (calls.length===1) return new Response(JSON.stringify({error:{param:'reasoning.effort',message:'unsupported'}}),{status:400});
    return [
      {type:'response.output_text.delta',delta:calls.length===2?'first':'second'},
      calls.length===2?{type:'response.incomplete',response:{incomplete_details:{reason:'max_output_tokens'}}}
        :{type:'response.completed',response:{}}
    ];
  });
  const reply=await a.run('say hello');
  assert.equal(reply.content,'firstsecond');
  assert.deepEqual(calls.map(r=>r.reasoning.effort),['max','xhigh','xhigh']);
  assert.match(JSON.stringify(calls.at(-1).input),/first/);
});

test('Responses 不执行中断的工具参数，不对过滤、中止或未知原因进行续写',async t=>{
  const calls=[];
  mockResponses(t,request=>{
    calls.push(request);
    return [
      {type:'response.output_item.done',item:{type:'function_call',name:'read_file',arguments:'{"path":"absent"}',call_id:'t1'}},
      {type:'response.incomplete',response:{incomplete_details:{reason:'content_filter'}}}
    ];
  });
  const a=fixture(t,{protocol:'responses',reasoningEffort:'persistent',maxSteps:2});
  const reply=await a.run('say hello',{onToolStart:()=>assert.fail('unexpected tool')});
  assert.equal(reply.stopped,true);
  assert.equal(calls.length,1);
  assert.equal(a.messages.some(m=>m.tool_calls),false);
});

test('Responses 长度截断严格遵守显式续写上限，没有通知回调也能停止',async t=>{
  const a=fixture(t,{protocol:'responses',reasoningEffort:'persistent',maxAutoContinue:1,maxSteps:1});
  let calls=0;
  mockResponses(t,()=>{
    assert.ok(++calls<=2);
    return [{type:'response.output_text.delta',delta:'x'},
      {type:'response.incomplete',response:{incomplete_details:{reason:'max_output_tokens'}}}];
  });
  const reply=await a.run('say hello');
  assert.equal(calls,2);
  assert.equal(reply.stopped,true);
  assert.equal(reply.content,'xx');
});

test('完全拒绝某档推理强度的缓存不影响切换其他档位，兼容重试仍有次数上限',async()=>{
  const seen=[], cache=new Set();
  async function send(opts) {
    seen.push(opts.reasoning_effort);
    if (opts.stream_options) throw rejection('stream_options');
    if (opts.max_tokens) throw rejection('max_completion_tokens');
    if (opts.reasoning_effort && opts.reasoning_effort!=='medium') throw rejection('reasoning_effort');
    return true;
  }
  for (const level of ['max','medium','max','xhigh','medium']) {
    await compatibleRequest(send,{reasoning_effort:level,stream_options:{},max_tokens:4096},cache);
  }
  assert.deepEqual(seen,['max','max','max','xhigh','high',undefined,'medium',undefined,'xhigh',undefined,'medium']);
  const attempts=[];
  for (const budget of [24576,32768,24576]) {
    await compatibleRequest(async opts=>{
      attempts.push(opts.thinking?.budget_tokens || opts.thinking?.type);
      if (opts.output_config) throw rejection('output_config');
      if (opts.thinking?.budget_tokens===24576) throw rejection('budget_tokens');
    },{thinking:{type:'adaptive'},output_config:{effort:'max'}},cache,undefined,budget);
  }
  assert.deepEqual(attempts,['adaptive',24576,undefined,32768,undefined]);
});

test('Responses 只拒绝摘要时保留 max，后续请求不重复发送摘要参数',async t=>{
  const a=fixture(t,{protocol:'responses',reasoningEffort:'ultra',acceptanceGate:false});
  const seen=[];
  mockResponses(t,request=>{
    seen.push(request.reasoning);
    if (request.reasoning?.summary) return new Response(JSON.stringify({error:{param:'reasoning.summary'}}),{status:400});
    return [{type:'response.output_text.delta',delta:'ok'},{type:'response.completed',response:{}}];
  });
  for (let i=0;i<2;i++) assert.equal((await a.run('say ok')).content,'ok');
  assert.deepEqual(seen,[{effort:'max',summary:'auto'},{effort:'max'},{effort:'max'}]);
});
