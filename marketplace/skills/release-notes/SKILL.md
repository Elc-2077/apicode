---
name: release-notes
description: 根据 git 提交历史生成面向用户的发布说明（按 新功能 / 修复 / 其他 分组，中文输出）
---

# 发布说明生成

当用户要求「写发布说明 / changelog / release notes」时：

1. 先运行 `git log --oneline <上一个 tag>..HEAD`（或最近 50 条提交）了解改动。
2. 按以下结构输出 Markdown：
   - **新功能**：新增的命令、工具、配置项
   - **修复**：bug 修复
   - **改进**：体验、性能、文档
   - **破坏性变更**（如有）：升级注意事项
3. 每条一句话说清「用户能感知到什么」，不要照抄提交信息；合并同类项。
4. 末尾给出升级命令：`npm install -g api-code-cli@latest`。
