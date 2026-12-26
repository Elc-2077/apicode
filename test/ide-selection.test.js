'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { suggest, validate, hunks } = require('../src/ide-selection');
const { Review } = require('../extensions/vscode/review-model');
const { resolveCli } = require('../extensions/vscode/cli');
const pkg = require('../package.json');
const manifest = require('../extensions/vscode/package.json');

test('扩展版本、CLI 地址和输入边界', () => {
  assert.equal(manifest.version,pkg.version);
  assert.equal(manifest.capabilities.untrustedWorkspaces.supported,false);
  assert.throws(()=>resolveCli('node_modules/evil/cli.js'));
  assert.throws(()=>resolveCli('file.cmd'));
  assert.throws(()=>validate({selection:'',instruction:'改'}));
  assert.throws(()=>validate({selection:'x'.repeat(48001),instruction:'改'}));
  assert.throws(()=>validate({selection:'x',instruction:' '}));
  assert.throws(()=>new Review(0,'abc',[{offset:4,before:'',after:'x'}]));
  assert.throws(()=>new Review(0,'abc',[{offset:1,before:'a',after:'A'}]));
});
test('分块还原兼容行尾、插入、删除、中文、空行与 UTF-16', () => {
  const examples=['','a','a\n','a\n\n','b\na\nc','\n','首行\n原文🙂\n末行','首行\n原文🙂\n尾巴\n'];
  for (const eol of ['\n','\r\n']) for (const a of examples) for (const b of examples) {
    const old=a.replace(/\n/g,eol), next=b.replace(/\n/g,eol);
    let output=old;
    const edits=hunks(old,b,eol);
    for (const h of edits.reverse()) {
      assert.equal(output.slice(h.offset,h.offset+h.before.length),h.before);
      output=output.slice(0,h.offset)+h.after+output.slice(h.offset+h.before.length);
    }
    assert.equal(output,next);
  }
});
test('接受、拒绝及两类撤销均只影响目标块，外部插入自动平移，重叠修改作废', () => {
  const selection='a\nkeep\nb\nmore\nc';
  let text='pre\n'+selection+'\noutside\n';
  const review=new Review(4,selection,hunks(selection,'alpha\nkeep\nbeta\nmore\ngamma','\n'));
  const apply=(id,act)=>{
    const op=review.prepare(id,act);
    assert.ok(op);
    assert.equal(text.slice(op.offset,op.offset+op.before.length),op.before);
    text=text.slice(0,op.offset)+op.after+text.slice(op.offset+op.before.length);
    review.commit(op);
  };
  apply(2,'accept'); apply(0,'accept'); apply(1,'reject');
  assert.equal(text,'pre\nalpha\nkeep\nb\nmore\ngamma\noutside\n');
  assert.equal(review.prepare(1,'accept'),null);
  review.rebase([{rangeOffset:0,rangeLength:0,text:'我的'},{rangeOffset:text.length,rangeLength:0,text:'end'}]);
  text='我的'+text+'end';
  apply(1,'undo'); apply(1,'accept'); apply(0,'undo'); apply(2,'undo');
  assert.equal(text,'我的pre\na\nkeep\nbeta\nmore\nc\noutside\nend');
  review.rebase([{rangeOffset:text.indexOf('beta')+1,rangeLength:1,text:'!'}]);
  assert.equal(review.prepare(1,'undo'),null);
  assert.ok(review.prepare(2,'accept'));
});
test('三种模型协议仅接收选区、语言、指令，不附带工具或其他上下文', async () => {
  const input={selection:'const a=1;',language:'javascript',instruction:'改值',path:'private.js',extra:'secret'};
  const raw=JSON.stringify({replacement:'const a=2;'});
  for (const kind of ['openai','anthropic','responses']) {
    let request;
    const create=async body=>{
      request=body;
      if (kind==='anthropic') return {stop_reason:'end_turn',content:[{type:'text',text:raw}]};
      if (kind==='responses') return {output_text:raw,status:'completed'};
      return {choices:[{finish_reason:'stop',message:{content:raw}}]};
    };
    const provider={kind,model:'test',client:{chat:{completions:{create}},messages:{create},responses:{create}}};
    const out=await suggest(input,{provider,config:{protocol:kind}});
    assert.deepEqual(out.hunks,[{offset:0,before:input.selection,after:'const a=2;'}]);
    assert.equal(request.tools,undefined);
    assert.match(JSON.stringify(request),/const a=1/);
    assert.doesNotMatch(JSON.stringify(request),/private\.js|secret/);
  }
});
test('截断输出、无结构回复和提供方错误不会成为补丁或泄露错误正文',async()=>{
  const input={selection:'a',instruction:'b'};
  for (const reply of [null,'解释文字',JSON.stringify({replacement:'ok'})]) {
    const provider={kind:'openai',model:'m',client:{chat:{completions:{async create(){
      if (!reply) throw Error('very-private');
      return {choices:[{finish_reason:reply==='解释文字'?'stop':'length',message:{content:reply}}]};
    }}}}};
    await assert.rejects(suggest(input,{provider,config:{}}),e=>!e.message.includes('very-private'));
  }
});
