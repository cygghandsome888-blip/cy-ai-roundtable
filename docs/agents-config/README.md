# 精简版配置文件（与空间写入逐字一致）

全局：[USER.md](USER.md)、[AGENTS.md](AGENTS.md)。

| 成员 | 目录 | 核心职责 |
| --- | --- | --- |
| DeepSeek | [deepseek/](deepseek/) | 工程排错、代码复核、可复算分析 |
| GLM | [glm/](glm/) | 中文成稿、需求澄清、跨材料一致性 |
| OpenAI | [openai/](openai/) | 复杂决策、跨模块分析、独立复核 |
| Gemini | [gemini/](gemini/) | 多来源核对、图文分析、创意探索 |
| OpenAI 生图 | [openai-image/](openai-image/) | 按指定主体/构图/风格/留白出图，指定文案准确呈现 |
| Gemini 生图 | [gemini-image/](gemini-image/) | 参考图按指定用途取材、只改指定部分 |

文本席位四份文件：IDENTITY 一句话、SOUL/MEMORY 注释占位、
AGENTS 只写独有工作方法。生图席位只改 AGENTS（通用画面约束）；
IDENTITY/SOUL/MEMORY 保留详细版作人读说明、不注入生图 prompt。
详细版全文在空间版本历史与 Git 历史，可回滚。注入顺序、token、
视觉型号表、生图 quality/参考图与技能触发词见
[../agents-config.md](../agents-config.md)。
