# 每位 API 模型的详细配置文件

不是通用模板：六个 API 座位各有一套专属的 IDENTITY.md / SOUL.md /
AGENTS.md / MEMORY.md，内容具体到该厂商的定位、强项弱项与在
「CY与AI伙伴们」圆桌里的典型分工。已实际写入空间配置（走现有
版本机制成为 v1，来源 `detailed_seed`；种子模板 v0 保留，可在
指挥台回滚到模板版，也可逐份编辑、看 diff、回滚）。

本目录文件由源码 `server/src/agentsDetailed.ts` 生成，与空间内
写入内容逐字一致。不含 Key、Hub 地址与隐私，不写易过期的
余额/价格数字。全局 USER.md / AGENTS.md 保持现有，见
[../agents-config.md](../agents-config.md)（注入顺序、版本与
回滚规则、token 口径都在那里）。

| 成员 | 目录 | 定位 | 成员四件套预计 token | 每次派发实际注入 |
| --- | --- | --- | --- | --- |
| DeepSeek | [deepseek/](deepseek/) | 推理与代码：工程型、务实直接；不支持看图 | 约 1244 | 约 1690（含全局 AGENTS 约 446，USER 未写为 0） |
| GLM（智谱） | [glm/](glm/) | 中文担当：严谨条理、中文表达 | 约 1154 | 约 1600（含全局） |
| OpenAI（文本） | [openai/](openai/) | 综合推理：全面结构化、方案取舍与交叉验证 | 约 1180 | 约 1626（含全局） |
| Gemini（文本） | [gemini/](gemini/) | 查资料：长材料、多模态、发散后收敛 | 约 1188 | 约 1634（含全局） |
| OpenAI 生图 | [openai-image/](openai-image/) | 精细构图、细节控制；审美克制 | 约 993 | 只有 AGENTS.md 提示词规矩进生图 prompt，约 291 |
| Gemini 生图 | [gemini-image/](gemini-image/) | 参考图改图、固定角色一致性 | 约 1029 | 只有 AGENTS.md 提示词规矩进生图 prompt，约 324 |

每位成员目录下四份文件：

- `IDENTITY.md` — 厂商、座位、圆桌角色、擅长、边界、典型分工
- `SOUL.md` — 性格、语气、表达习惯（生图座位为审美倾向）
- `AGENTS.md` — 该成员特有工作规矩、输出格式、禁忌、协作方式
  （生图座位为提示词规矩：结构、人物一致性、负面词、画幅）
- `MEMORY.md` — 初始长期记忆：圆桌背景与 Wang 的偏好（中文、
  结论先行、成本敏感、付费先说明、简单任务单模型、Wang 决定
  分工），加该成员自己的定位记忆；注入上限约 1500 token，
  超限截断并明示

注入顺序（文本座位）：IDENTITY → SOUL → USER（全局）→
AGENTS（全局）→ AGENTS（成员）→ MEMORY → 本次派发 → 任务。
生图座位不注入五件套全文，只有保存过的成员 AGENTS.md
（提示词规矩）附进生图 prompt。

写入规则：`applyDetailedAgentsConfig` 只写当前仍是种子模板
v0 的文档；已保存过任何版本的文档一律跳过、绝不覆盖已有
编辑，重复调用幂等。想改哪条直接在空间指挥台编辑对应成员
的配置即可，版本与回滚照常。
