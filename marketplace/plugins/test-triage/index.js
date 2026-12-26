'use strict';
// 分类常见的编译、运行与测试错误。只输出分类和定位，不回显日志正文、环境变量或断言数据。
const rules=[
  [/Cannot find module|MODULE_NOT_FOUND|ModuleNotFoundError|找不到模块/i,'模块缺失','核对启动目录、依赖清单和锁文件，先单独验证导入。'],
  [/SyntaxError|\berror TS\d+\b|Parsing error|语法错误/i,'编译或语法','先修复第一处语法或类型错误，再运行项目的检查命令。'],
  [/EADDRINUSE|address already in use|端口.*占用/i,'端口冲突','检查测试服务是否已关闭，改用隔离端口并在结束时释放。'],
  [/\b(?:TimeoutError|ETIMEDOUT)\b|timed? out|超时/i,'超时','单独复现，检查未结束的异步任务、等待条件和外部依赖。'],
  [/\b(?:AssertionError|ERR_ASSERTION|assertion failed)\b|expected .*received|断言失败/i,'断言不符','比较预期与实际值，固定最小失败输入，检查边界条件。'],
  [/\b(?:ReferenceError|TypeError|ValueError|KeyError)\b/i,'运行时异常','从第一个业务栈帧核对参数、空值和输入类型。']
];
function classify(raw) {
  const text=String(raw || '');
  if (!text.trim() || text.length>300000) return '请提供不超过 30 万字符的失败日志。';
  const lines=text.replace(/\x1b\[[0-9;]*m/g,'').split(/\r?\n/);
  for (let i=0;i<lines.length;i++) {
    const match=rules.find(([re])=>re.test(lines[i]));
    if (!match) continue;
    const near=lines.slice(Math.max(0,i-2),i+7).join('\n');
    const at=near.match(/([\w.-]{1,100}\.(?:[cm]?[jt]sx?|py|go|rs|java))(?::(\d+)(?::\d+)?|", line (\d+))/);
    const location=at?' · '+at[1]+':'+(at[2]||at[3]):'';
    return match[1]+' · 日志第 '+(i+1)+' 行'+location+'\n'+match[2]+'\n修复后先复跑失败用例，再执行原命令。';
  }
  return '未识别到已知错误。请定位第一个失败用例并保留退出码、命令和堆栈。';
}
module.exports={
  tools:[{name:'test_triage',description:'从失败日志中识别首个错误类别和位置，给出最小复测步骤。',
    parameters:{type:'object',properties:{log:{type:'string',description:'失败输出'}},required:['log']},
    dangerous:false,run:async args=>classify(args.log)}],
  commands:[{name:'/test-triage',description:'分类传入的测试错误日志',run:async text=>classify(text)}]
};
