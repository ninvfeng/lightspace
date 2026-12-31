# Light Space（轻空间）

**微信里说一句话，电脑上的 AI 替你干活，做完把结果发回来。**

轻空间是你的 AI 大管家。你交代事情，它安排电脑上的 AI 帮手去做：修网站、改文案、查问题、每天定时汇报。人不在电脑前也没关系。

- **不用另付 API 费**：直接用你已经买好的 AI 订阅，比如 Claude Code、Codex。
- **几个项目一起推进**：每个项目有自己的帮手，自动挑合适的 AI。
- **记住你定过的规矩**：说过一次「以后都这样」，下次照办。

## 三步上手

**1. 安装**：在电脑终端里粘贴这一行，缺什么它会告诉你。

```bash
curl -fsSL https://raw.githubusercontent.com/ninvfeng/lightspace/main/install.sh | bash
```

**2. 绑定微信**：装完自动进入设置，选好 AI，用微信扫一扫。也可以手动打开：

```bash
lightspace setup
```

**3. 发一句话**：打开微信里的 ClawBot，说「你好，你能帮我做什么？」

电脑上要有一个已登录的 AI 工具。遇到问题运行 `lightspace doctor`，它会告诉你怎么解决。

## 在微信里可以这样说

| 想做什么 | 直接说 |
| --- | --- |
| 添加项目 | 把 ~/code/my-app 加进来，叫 app |
| 派活 | app 登录不上了，帮我修好 |
| 看进度 | 现在都在忙什么？ |
| 定时 | 每天早上 8 点告诉我昨天有什么变化 |
| 立规矩 | 以后改完先给我看，别直接上线 |
| 只记下来 | `/note 首页可以加个搜索框` |
| 重新开始聊 | 新对话 |

不用微信也行，在电脑上运行 `lightspace send "你想说的话"`。

## 了解更多

- [官网](https://space.lighttools.net) · [功能一览](https://space.lighttools.net/features.html)
- [快速上手](docs/getting-started.md)：详细步骤、支持的 AI 工具、常用命令、常见问题
- [工作原理](docs/architecture.md)：它是怎么设计和运行的
- [扩展开发](docs/extending.md)：调整 AI 分配、写插件、接入新工具、参与开发

## 致谢与许可

微信连接部分移植自 [pi-weixin-bridge](https://github.com/fyc09/pi-weixin-bridge)（MIT），基于腾讯官方 ClawBot / iLink 接口，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

[MIT](./LICENSE)
