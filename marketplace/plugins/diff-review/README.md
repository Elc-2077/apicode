# diff-review

按文件汇总补丁，标记冲突、调试输出和被跳过的测试。

在项目根目录运行 `apicode plugin install bundled:diff-review`，重启会话或重新加载插件。

工具 `custom_diff_review` 接收字符串字段 `diff`，也可以使用 `/diff-review <文本>`。单次最多 30 万字符。输入只在当前进程中处理，不读取项目文件，不访问网络，不运行命令。结果是静态提示，实际状态需要通过项目测试确认。
