# test-triage

定位测试日志首个常见错误，给出分类与复测建议。

在项目根目录运行 `apicode plugin install bundled:test-triage`，重启会话或重新加载插件。

工具 `custom_test_triage` 接收字符串字段 `log`，也可以使用 `/test-triage <文本>`。单次最多 30 万字符。输入只在当前进程中处理，不读取项目文件，不访问网络，不运行命令。结果是静态提示，实际状态需要通过项目测试确认。
