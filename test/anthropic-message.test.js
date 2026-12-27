'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {once} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Agent = require('../src/agent');
const {executeRequest, anthropicAdapter} = require('../src/provider-adapters');

// 使用真实 SDK 和本机 HTTP 端点，检查 SDK 的非流式上限、请求正文和 AbortSignal。
async function localAgent(t, respond, options = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(),'apicode-messages-'));
  const requests = [];
  const server = http.createServer(async (req,res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    requests.push(body);
    respond(res, body, requests.length);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => {
    const closed = once(server,'close');
    server.close();
    server.closeAllConnections();
    await closed;
    fs.rmSync(rootDir,{recursive:true,force:true,maxRetries:5});
  });
  const agent = new Agent({
    rootDir, type:'anthropic', model:'claude-sonnet-4-5', apiKey:'local-only',
    baseUrl:'http://127.0.0.1:' + server.address().port + '/v1',
    retry:{retries:0}, agentsMd:{text:'',files:[],chars:0}, memoryEnabled:false,
    hooksEnabled:false, acceptanceGate:false, reasoningEffort:'ultra', ...options
  });
  return {agent,requests};
}

function json(res, body, status = 200) {
  res.writeHead(status, {'content-type':'application/json'});
  res.end(JSON.stringify(body));
}
function message(extra = {}) {
  return {id:'m1', type:'message', role:'assistant', model:'claude-sonnet-4-5', content:[],
    stop_reason:null, stop_sequence:null, usage:{input_tokens:11,output_tokens:1}, ...extra};
}
function events(res) {
  res.writeHead(200, {'content-type':'text/event-stream'});
  const send = (type, payload = {}) => res.write('event: '+type+'\ndata: '+JSON.stringify({type,...payload})+'\n\n');
  send('message_start', {message:message()});
  let index=0;
  return {
    block(content_block, ...deltas) {
      send('content_block_start',{index, content_block});
      for (const delta of deltas) send('content_block_delta',{index,delta});
      send('content_block_stop',{index});index++;
    },
    finish(stop_reason='end_turn') {
      send('message_delta',{delta:{stop_reason,stop_sequence:null},usage:{output_tokens:7}});
      send('message_stop');
      res.end();
    }
  };
}
function reply(res, text='OK', reason='end_turn') {
  const stream=events(res);
  stream.block({type:'text',text:''},{type:'text_delta',text});
  stream.finish(reason);
}

test('Claude 默认大输出通过 SDK 走流式，保留 max、用量、签名、分片工具参数和压缩摘要',async t=>{
  const {agent,requests}=await localAgent(t,(res,body,n)=>{
    if (n>1) return reply(res,n===2?'done':'summary');
    const stream=events(res);
    stream.block({type:'thinking',thinking:'',signature:''},
      {type:'thinking_delta',thinking:'check'}, {type:'signature_delta',signature:'signature'});
    stream.block({type:'tool_use',id:'tool1',name:'read_file',input:{}},
      {type:'input_json_delta',partial_json:'{"path":'}, {type:'input_json_delta',partial_json:'"demo.txt"}'});
    stream.finish('tool_use');
  });
  fs.writeFileSync(path.join(agent.rootDir,'demo.txt'),'demo content');
  const thinking=[],text=[];
  const answer=await agent.run('read demo.txt',{onReasoning:x=>thinking.push(x),onText:x=>text.push(x)});
  assert.equal(answer.content,'done');
  assert.deepEqual(thinking,['check']);
  assert.deepEqual(text,['done']);
  assert.equal(answer.usage.totalTokens,36);
  assert.equal(requests.length,2);
  assert.equal(requests[0].max_tokens,64000);
  assert.equal(requests[0].output_config.effort,'max');
  assert.equal(requests[0].thinking.type,'adaptive');
  assert.equal(requests[1].messages.at(-2).content[0].signature,'signature');
  assert.match(JSON.stringify(requests[1].messages.at(-1)),/demo content/);
  assert.equal((await agent.compact()).summary,'summary');
  assert.equal(requests.length,3);
  assert.ok(requests.every(x=>x.stream===true && !('signal' in x)));
});

test('大输出遇到拒绝时按旧接口的思考预算回退，截断续写及完整 JSON 响应都只计费一次',async t=>{
  const {agent,requests}=await localAgent(t,(res,body,n)=>{
    if (body.output_config) return json(res,{type:'error',error:{type:'invalid_request_error',message:'unsupported output_config.effort'}},400);
    if (n===2) return reply(res,'first','max_tokens');
    json(res,message({content:[{type:'text',text:'last'}],stop_reason:'end_turn'}));
  },{reasoningEffort:'persistent',maxOutputTokens:45000,maxAutoContinue:1});
  const result=await agent.run('say firstlast');
  assert.equal(result.content,'firstlast');
  assert.equal(requests.length,3);
  assert.equal(result.usage.totalTokens,30);
  assert.deepEqual(requests.map(x=>x.thinking.budget_tokens),[undefined,32768,32768]);
  assert.ok(requests.every(x=>x.max_tokens===45000 && x.stream && !('signal' in x)));
});

test('短请求沿用非流式消息并保留较小的显式上限，取消信号不会发给服务商',async t=>{
  const {agent,requests}=await localAgent(t,res=>json(res,message({content:[{type:'text',text:'short'}],stop_reason:'end_turn'})),
    {maxOutputTokens:4096});
  assert.equal((await agent.run('short')).content,'short');
  assert.equal(requests.length,1);
  assert.equal(requests[0].max_tokens,4096);
  assert.ok(!requests[0].stream && !('signal' in requests[0]));
});

test('流式工具参数中断或无效时拒绝执行，不能将截断的参数补成有效命令',async t=>{
  const {agent,requests}=await localAgent(t,(res,body,n)=>{
    const stream=events(res);
    stream.block({type:'tool_use',id:'tool1',name:'read_file',input:{}},{type:'input_json_delta',partial_json:'{"path":"x"'});
    if (n===1) return res.end();
    stream.finish('tool_use');
  },{maxOutputTokens:45000});
  let tools=0;
  for(let n=0;n<2;n++) {
    await assert.rejects(agent.run('read x',{onToolStart:()=>tools++}),/stream ended|工具参数不完整/);
  }
  assert.equal(requests.length,2);
  assert.equal(tools,0);
});

test('真实 SDK 在响应中途收到用户停止时关闭连接，不重试或继续生成',async t=>{
  const ctrl=new AbortController();
  let closed;
  const {agent,requests}=await localAgent(t,res=>{
    closed=once(res,'close');
    const stream=events(res);
    stream.block({type:'text',text:''},{type:'text_delta',text:'partial'});
    setTimeout(()=>ctrl.abort(),50);
  },{maxOutputTokens:64000,streamIdleMs:4000});
  const result=await executeRequest(agent,{signal:ctrl.signal},0,anthropicAdapter);
  assert.equal(result.kind,'aborted');
  await closed;
  assert.equal(requests.length,1);
  assert.equal(agent.usage.totalTokens,0);
});
