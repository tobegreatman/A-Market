# 结构 · A 股行情结构终端

以「结构」为视角的 A 股行情分析终端，把盘面宽度、行业资金、市场主线、个股量价、宏观周期与知识图谱组织成六个页面。前端图表全部为自绘 SVG（分时、K 线、Treemap、Sankey、美林时钟、力导向图谱），不依赖第三方图表库。

> 本项目仅用于行情研究与数据可视化，不构成任何投资建议。数据来自公开行情接口，可能存在延迟、缺失或口径差异，请以交易所与券商终端为准。

![盘面 · 深色](.screenshots/overview.png)

## 功能模块

| 页面 | 路由 | 核心内容 |
| --- | --- | --- |
| 盘面 | `/` | 指数结构、市场宽度、13 档涨跌分布、六因子情绪温度、行业热力图、结构速读 |
| 资金 | `/flow` | 行业主力净流入、四档资金正贡献、资金水位、20 日资金轨迹、桑基图、行业明细 |
| 主线 | `/mainlines` | 题材阶段判定（萌芽 / 发酵 / 加速 / 分歧 / 退潮）、强度与拥挤度拆解、事件流 |
| 个股 | `/stocks`、`/stocks/:code` | 分时与日 K、四档资金、筹码分布、财务摘要、估值分位、自选列表 |
| 周期 | `/cycle` | 美林时钟、宏观刻度、PMI / CPI / PPI 月度序列、风格矩阵、历史类比 |
| 宇宙 | `/universe` | 宏观 → 中观 → 微观知识图谱、节点详情与课题卡片 |

全局能力：`⌘K` / `/` 唤起检索与跳转、深色 / 浅色主题切换、顶部行情带盘中自动轮询（页面隐藏时暂停）、自选股本地持久化（最多 12 只，自动去重）。

![资金 · 浅色](.screenshots/light-flow.png)

## 数据来源与降级策略

| 数据维度 | 主渠道 | 回退 |
| --- | --- | --- |
| 指数 / 个股实时报价、分时、日 K、四档资金 | 腾讯行情 | 最近一次成功快照 → 演示快照 |
| 全市场快照、行业 / 概念快照、涨停池 / 炸板池 | 新浪财经 | 最近一次成功快照 → 演示快照 |
| 行业板块四档资金与 20 日历史 | 东方财富 | 新浪全单口径（显式切换指标并标注） |
| PMI / CPI / PPI 与周期模型 | 东方财富 datacenter | 演示快照（标注） |

`MARKET_DATA_PROVIDER` 控制渠道模式：

- `auto`（默认）：实时优先。逐方法降级，单个上游失败只影响对应模块；失败后先回放最近一次成功结果，从未成功过才使用演示快照。
- `live`：只使用实时数据，失败直接报错。
- `demo`：只使用本地演示快照，便于离线开发与视觉回归。

所有响应都带 `source.mode`（`live` / `demo` / `mixed`）与 `source.note`，前端据此显示数据徽标与口径说明。无法真实获取的字段显式标注为「不可用」，不用 0 或默认值冒充；演示数据不会与实时行情同权展示。

个股错误语义分层：

| 状态 | `reason` | 含义 |
| --- | --- | --- |
| 404 | `STOCK_NOT_FOUND` | 代码合法但标的不存在 |
| 503 | `DATA_STALE` | 行情或 K 线过期且无可用快照 |
| 502 | `DATA_UNAVAILABLE` | 上游暂时不可用，非「未找到」 |

## 技术栈

- 前端：React 19 + TypeScript + Vite 6 + React Router 7，自绘 SVG 图表
- 后端：Fastify 5 + tsx，Node.js >= 20
- 共享层：`@am/contracts` 提供跨端类型、情绪 / 主线 / 周期模型与回测内核
- 工程：npm workspaces monorepo、Node.js 原生 `node:test`、GitHub Actions（typecheck → test → build）、PM2 生产托管

## 目录结构

```
A-Market/
├── apps/
│   ├── api/                  # Fastify API（默认 3666）
│   │   └── src/
│   │       ├── providers/     # 数据渠道：demo / fallback / live
│   │       ├── market-service.ts
│   │       └── routes.ts
│   └── web/                  # React 前端（开发与预览 8888）
│       └── src/
│           ├── app/           # Shell、路由、命令面板
│           ├── features/      # 六个页面
│           ├── components/    # Panel、Sparkline 等基础组件
│           ├── design/        # tokens / shell / components / modules / fonts
│           └── lib/           # API 客户端、格式化、几何计算
├── packages/
│   └── contracts/            # 共享类型、模型、演示 fixtures
├── tests/                    # 53 项单元测试
├── tools/backtest/           # 分层回测、诊断与报告
├── ecosystem.config.cjs      # PM2 配置
├── note.txt                  # 启动与运维手册
└── README.md
```

## 快速开始

要求 Node.js >= 20，npm 自带 workspaces 支持。

```bash
npm install
npm run dev
```

- 前端：http://localhost:8888
- API：http://127.0.0.1:3666
- 开发模式下 Vite 将 `/api` 代理到 `3666`，支持 HMR。

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | 同时启动 API（tsx watch）与前端（Vite） |
| `npm run dev:api` / `npm run dev:web` | 只启动后端 / 前端 |
| `npm run build` | 类型检查并构建前端产物 |
| `npm run preview` | 预览生产构建（8888） |
| `npm run typecheck` | 前后端 TypeScript 类型检查 |
| `npm test` | 运行全部单元测试 |
| `npm run pm2:start` | 构建前端并用 PM2 启动 api + web（已运行则 reload） |
| `npm run pm2:restart` / `pm2:stop` / `pm2:delete` | 重启 / 停止 / 移除 PM2 进程 |
| `npm run pm2:logs` | 查看 PM2 日志 |

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `3666` | API 监听端口 |
| `HOST` | `0.0.0.0` | API 监听地址 |
| `MARKET_DATA_PROVIDER` | `auto` | `auto` / `live` / `demo` |
| `LOG_LEVEL` | `info` | Fastify 日志级别 |
| `VITE_API_BASE` | `/api` | 前端请求的 API 基础路径 |

## API 概览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查、当前渠道与运行时长 |
| GET | `/api/market/overview` | 盘面结构：指数、宽度、分布、情绪、热力图 |
| GET | `/api/market/tape` | 顶部行情带（指数报价与涨跌家数） |
| GET | `/api/flow` | 行业资金流全周期数据 |
| GET | `/api/mainlines` | 市场主线、阶段与事件 |
| GET | `/api/stocks` | 活跃个股列表 |
| GET | `/api/stocks/:code` | 个股详情（6 位代码） |
| GET | `/api/cycle` | 经济周期与宏观序列 |
| GET | `/api/universe` | 知识宇宙图谱 |
| GET | `/api/search?q=` | 标的与模块检索 |

响应头统一包含 `x-data-provider`，`/api/*` 均设置 `cache-control: no-store`；服务层另有 3 秒 ~ 10 分钟的 TTL 缓存与请求合并，避免重复打到上游。错误响应格式：

```json
{
  "error": {
    "code": 503,
    "reason": "DATA_STALE",
    "message": "K 线数据已过期"
  }
}
```

## 生产部署（PM2）

```bash
npm run pm2:start     # 构建前端 + 启动 api(3666) 与 web(8888)
npm run pm2:restart   # 修改后端代码后重启
npm run pm2:stop      # 停止
```

前端为生产构建产物，修改前端代码后必须重新构建（`pm2:start` 已包含构建）。开发模式与 PM2 模式占用相同端口，不能同时运行，切换前先 `npm run pm2:stop`。

后端通过 `node --import tsx` 直接加载 TypeScript，不使用 tsx CLI，避免 PM2 派生子进程弹出常驻控制台窗口。完整运维说明（日志路径、开机自启、端口排查）见 [note.txt](note.txt)。

## 扩展数据渠道

所有渠道实现 `MarketDataProvider` 接口（[types.ts](apps/api/src/providers/types.ts)），上层路由与前端无需改动：

1. 在 `apps/api/src/providers/` 下新建渠道实现，将外部数据映射为 `@am/contracts` 中的类型；
2. 在 [index.ts](apps/api/src/index.ts) 中注册，并决定是否参与 `FallbackProvider` 的自动降级链；
3. 无法提供的粒度可以返回空值或抛错，由降级层逐方法回退。

## 回测工具

`tools/backtest/` 使用真实板块日线与宏观数据检验主线强度、拥挤度、阶段判定的截面预测力，包含前视控制与 Newey-West 显著性修正：

```bash
npm run bt:fetch     # 抓取板块 / 宏观数据
npm run bt:panel     # 构建行业与概念面板
npm run bt:run       # 分层回测
npm run bt:stage     # 阶段分析
npm run bt:diagnose  # 诊断
npm run bt:cycle     # 周期检验
npm run bt           # 依次执行全部步骤
```

结论与口径缺口见 [REPORT.md](tools/backtest/REPORT.md)。

## 设计语言

- 深色「墨玉」：深墨绿黑底、黄铜强调、朱砂为涨 / 青玉为跌（A 股惯例）
- 浅色「宣纸」：米白画布、纸页浮起的面板层级，与深色共享一套 RGB 三元组令牌
- 布局：84px 左侧导轨 + sticky 行情带，移动端切换为底部导航
- 字体：Bodoni Moda 展示数字、DM Mono 展示数据，中文走系统宋体 / 黑体栈；西文字体经 npm 自托管，无 Google Fonts 外部请求
- 文本四级与涨跌色在画布、面板、一级面板三种底色上均满足 WCAG AA（4.5:1）
