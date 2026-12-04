# 野外采样本

野外采样员离线记录采样点位和样品编号，封袋后拍照留证，回网后核对本机留存记录并同步提交。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/views/RevisitView.vue         点位复访待办 / 逐件复核 / 已办回执
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   │   └── revisit/contract.ts           复访清单格式契约（内容生成与纯规则）
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/api/revisit-service.ts 复访出件 / 复核 / 配套 / 确认 / 回执编排
│   ├── src/data/csv.ts            唯一一份 CSV 转义 / 回读 / BOM / 指纹写法
│   ├── src/data/revisit-store.ts  复访出件登记、待办、资料、回执持久化
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 采样点位 | `location` | 采样点位 | 点位编号、经纬度值、海拔高度 |
| 样品登记 | `specimen` | 样品 | 样品编号、样品类型、采集深度 |
| 封袋记录 | `bag` | 封袋 | 封袋编号、含样品数、封袋时间 |
| 现场拍照 | `photo` | 照片 | 照片编号、拍摄时间、拍摄对象 |
| 路线记录 | `route` | 路线 | 路线编号、起点坐标、终点坐标 |
| 环境条件 | `env_cond` | 环境条件 | 记录时间、温度读数、湿度读数 |
| 地层描述 | `stratum` | 地层 | 描述编号、地层深度、岩性类型 |
| 工具管理 | `tool` | 工具 | 工具名称、规格型号、领用状态 |
| 污染防控 | `contamination` | 污染防控 | 防控编号、风险类型、防控措施 |
| 流转链条 | `chain` | 流转 | 流转编号、样品编号、交接人员 |
| 标签打印 | `label` | 标签 | 标签编号、标签格式、打印数量 |
| 保存条件 | `preserve` | 保存条件 | 条件编号、温度范围、湿度范围 |
| 出发清单 | `checklist` | 出发清单 | 清单编号、任务区域、装备项目 |
| 回网同步 | `sync` | 回网同步 | 同步批次、同步时间、同步条数 |
| 平行样品 | `duplicate` | 平行样 | 平行编号、原始样品、采样比例 |
| 盲样插入 | `blind` | 盲样 | 盲样编号、插入批次、插入位置 |
| 钻孔记录 | `borehole` | 钻孔 | 钻孔编号、开孔直径、终孔深度 |
| 水样采集 | `water_sample` | 水样 | 水样编号、采样深度、浊度值NTU |
| 气体检测 | `gas` | 气体检测 | 检测位置、气体类型、浓度读数 |
| 地质素描 | `geo_desc` | 地质素描 | 素描编号、素描对象、岩石类型 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `field-sampler:entries` 这一项，或调用 `resetModule(模块)`。

## 复访清单格式契约（路线记录 / 采样点位）

路线记录（`route`）与采样点位（`location`）的复访清单共用同一份格式契约：

- CSV 转义、拼装、回读、指纹只写在 `frontend/src/data/csv.ts` 一份；
  既有 `exportEntries` 与复访契约都走这里，转义结果与历史输出逐字节一致。
- 文件名沿用既有规则 `<moduleKey>.csv`（`route.csv` / `location.csv`），
  表头顺序沿用 `id, ...模块字段, status`，文件带 UTF-8 BOM，表格软件可直接打开。
- 内容生成在 `frontend/src/domain/revisit/contract.ts`（纯函数，只产出文本与规则结果）；
  出件编排（版本登记、旧版取代、同步点位复访待办、下载）在
  `frontend/src/api/revisit-service.ts`，内容生成与出件拆开。
- 复访业务状态（出件登记、待办、已领资料复核、已办回执）持久化在
  `localStorage` 的 `field-sampler:revisit` 键，与业务记录键 `field-sampler:entries` 分开。
- 页面入口是侧边栏「复访待办」（路由 `/revisit`，视图 `frontend/src/views/RevisitView.vue`）：
  点位经办对已领的 route.csv / location.csv 逐件复核——空件不能登为已确认；
  正文出件后被手工改动会标出逐格差异且不能凭以办理；旧版与出件处的登记更正分别留痕，
  旧件失效需先换件；路线与点位按配对编号（如 R4）配套核对、勾选明确确认后才发出原复访，
  同一配对只办一笔复访并生成可按「领取清单 / 采用坐标」查回的已办回执。
- 两页独立出件时文件只包含本模块自己的业务行与字段；回执中的采用坐标只取自一份已核验清单，
  不拼接两份坐标。浏览器控制台另挂有 `window.__fieldSamplerRevisit` 程序化入口，
  供场景编排与脚本复核使用。
