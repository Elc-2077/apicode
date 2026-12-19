# hello-world

apicode 插件市场的最小示例：

- 工具 `custom_hello`：模型可调用，返回 `Hello, <name>!`
- 命令 `/hello [名字]`：在 REPL 里直接运行

安装：

```bash
apicode hub install hello-world          # 或 apicode plugin install marketplace:hello-world
```

然后在 REPL 里输入 `/hello` 或 `/plugin` 查看启用状态。
