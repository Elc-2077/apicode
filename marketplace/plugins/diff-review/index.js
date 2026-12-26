'use strict';

// 仅读取用户传入的 unified diff；不访问 git、文件系统或网络，不回显代码行。
function review(input) {
  const text=String(input || '');
  if (!text.trim() || text.length>300000) return '请提供不超过 30 万字符的 unified diff。';
  const rows=[];
  let current, previous='', hunk=false, number=0;
  function start(name) {
    const file=name.split('\t')[0].replace(/^[ab]\//,'').replace(/[\x00-\x1f\x7f]/g,'').slice(0,180);
    current={file,adds:0,deletes:0,flags:[]};
    rows.push(current);
  }
  const lines=text.split(/\r?\n/);
  for (let i=0;i<lines.length;i++) {
    const line=lines[i];
    if (line.startsWith('diff --git ')) { hunk=false; current=null; continue; }
    if (line.startsWith('--- ') && lines[i+1]?.startsWith('+++ ')) {
      previous=line.slice(4);
      const target=lines[++i].slice(4);
      start(target==='/dev/null'?previous:target);
      hunk=false;
      continue;
    }
    const match=/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (match) { if (!current) start('（未命名）'); hunk=true; number=Number(match[1]); continue; }
    if (!hunk) continue;
    if (line.startsWith('-')) { current.deletes++; continue; }
    if (line.startsWith('+')) {
      current.adds++;
      const content=line.slice(1);
      if (current.flags.length<6) {
        if (/^\s*(?:<{7}|={7}|>{7})/.test(content)) current.flags.push(number+' 行有冲突标记');
        if (/^\s*(?:debugger\b|console\.(?:log|debug)\s*\()/.test(content)) current.flags.push(number+' 行有调试输出');
        if (/\b(?:it|test|describe)\.(?:only|skip)\s*\(/.test(content)) current.flags.push(number+' 行改变测试范围');
      }
    }
    if (/^[+ ]/.test(line)) number++;
  }
  if (!rows.length) return '没有识别到文本分块，请传入包含 @@ 行号的补丁。';
  const tests=rows.filter(r=>/(?:^|[/._-])(?:tests?|spec|__tests__)(?:$|[/.\\_-])/i.test(r.file));
  return ['改动 '+rows.length+' 个文件，含测试文件 '+tests.length+' 个',
    ...rows.slice(0,50).map(r=>r.file+'  +'+r.adds+' −'+r.deletes+(r.flags.length?' · '+r.flags.join('，'):'')),
    ...(rows.length>50?['其余文件已省略']:[]),
    ...(!tests.length?['补丁中未发现测试文件，请确认是否需要回归用例。']:[])].join('\n');
}

module.exports = {
  tools:[{name:'diff_review',description:'按文件汇总 unified diff 增删行数，标记冲突、调试输出和变动的测试范围。',
    parameters:{type:'object',properties:{diff:{type:'string',description:'含 @@ 分块的补丁文本'}},required:['diff']},
    dangerous:false,run:async args=>review(args.diff)}],
  commands:[{name:'/diff-review',description:'汇总提供的补丁文本',run:async text=>review(text)}]
};
