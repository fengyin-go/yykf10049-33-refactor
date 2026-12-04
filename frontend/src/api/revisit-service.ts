/**
 * 点位复访用例服务：出件、领取、逐件复核、配套核对、明确确认、已办回执。
 *
 * 分层约定：
 *  - data/csv.ts                 唯一的 CSV 转义/回读写法；
 *  - domain/revisit/contract.ts   复访清单格式契约与纯规则（内容生成/配对/差异）；
 *  - data/revisit-store.ts        出件登记、待办、资料、回执的持久化；
 *  - api/revisit-service.ts       本文件：出件与复核的业务编排（出件的「出」这一半）。
 *
 * 所有动作都是同步、确定性的；浏览器 UI 与外部脚本/单测调用同一套函数。
 */

import { listRows } from '../data/local-store'
import {
  getRevisitSnapshot,
  getRevisitStore,
  resetRevisitState as resetStore,
  saveRevisitStore,
  type DocumentReview,
  type IssuanceRecord,
  type ReceivedDocument,
  type RevisitReceipt,
  type RevisitTodo,
  type RevisitSnapshot,
  type ReviewVerdictKind,
  type ChecklistReceiptRef,
} from '../data/revisit-store'
import { filterRows } from './local-service'
import type { EntryRow } from '../data/types'
import {
  REVISIT_CONTRACT_VERSION,
  checklistFilename,
  describeDiff,
  diffDataRows,
  extractPairTokens,
  generateChecklist,
  isRevisitModuleKey,
  parseChecklistContent,
  primaryPairToken,
  rowsFromCsv,
  rowPairTokens,
  selectAdoptedCoordinate,
  tokensIntersect,
  type CellDiff,
  type ChecklistArtifact,
  type RevisitModuleKey,
} from '../domain/revisit/contract'
import { fingerprint, stripBom } from '../data/csv'

export interface ActionOutcome<T = undefined> {
  ok: boolean
  message: string
  data?: T
  duplicated?: boolean
}

export interface IssueOutcome extends ActionOutcome<{ artifact: ChecklistArtifact; issuance: IssuanceRecord; todos: RevisitTodo[] }> {}

export interface Evaluation {
  verdict: ReviewVerdictKind
  module: RevisitModuleKey | null
  filename: string
  columns: string[]
  pairKeys: string[]
  records: EntryRow[]
  rowCount: number
  digest: string
  matchedIssuance: IssuanceRecord | null
  latestIssuance: IssuanceRecord | null
  tamperDiffs: CellDiff[]
  correctionDiffs: CellDiff[]
  messages: string[]
}

export interface ReceiveInput {
  module?: string
  content: string
  filename?: string
  source?: ReceivedDocument['source']
  /** 界面在某张待办卡片内上传时直接指定归属。 */
  todoId?: string
}

export interface ConfirmRevisitInput {
  todoId?: string
  pairKey?: string
  /** 界面上的「我已核对并明确确认」勾选；服务端同样强制要求。 */
  explicit: boolean
  operator?: string
}

const MODULE_LABEL: Record<RevisitModuleKey, string> = {
  route: '路线记录',
  location: '采样点位',
}

function nowIso(): string {
  return new Date().toISOString()
}

function moduleLabel(key: string): string {
  return MODULE_LABEL[key as RevisitModuleKey] ?? key
}

function cloneSnapshot(): RevisitSnapshot {
  return getRevisitSnapshot()
}

/* ------------------------------------------------------------------ */
/* 出件：内容由契约生成，这里负责版本登记 + 待办同步                    */
/* ------------------------------------------------------------------ */

/**
 * 按复访清单格式契约出件：
 * 1. 用与既有导出相同的文件名/表头/BOM/转义生成内容（契约纯函数）；
 * 2. 登记一版出件记录，同一配对的旧版标记被新版取代（登记更正的留痕）；
 * 3. 把出件结果 upsert 到点位复访待办（按配对键 R4 归并，并发多次出件只同一条待办）。
 */
export function issueChecklist(key: string, filters: Record<string, string> = {}): IssueOutcome {
  if (!isRevisitModuleKey(key)) {
    return { ok: false, message: `只有路线记录与采样点位使用复访清单格式契约出件，收到模块：${key}` }
  }
  const moduleKey: RevisitModuleKey = key
  const rows = filterRows(listRows(key), filters)
  const artifact = generateChecklist(key, rows)
  const store = getRevisitStore()

  store.counters.issuance += 1
  store.seq[moduleKey] = (store.seq[moduleKey] ?? 0) + 1
  const seq = store.seq[moduleKey]
  const issuance: IssuanceRecord = {
    id: `iss-${moduleKey}-${seq}`,
    module: moduleKey,
    seq,
    contractVersion: REVISIT_CONTRACT_VERSION,
    filename: artifact.filename,
    columns: artifact.columns,
    content: artifact.content,
    digest: artifact.digest,
    rowCount: artifact.rowCount,
    entries: artifact.entries,
    dataRows: artifact.dataRows,
    pairKeys: artifact.pairKeys,
    issuedAt: nowIso(),
    supersededBy: null,
  }
  store.issuances.push(issuance)

  // 配对键：有业务行时按每行主编号；空件落到模块兜底桶。
  const pairKeys = artifact.pairKeys.length
    ? uniqueOrdered(artifact.entries.map((row) => primaryPairToken(moduleKey, row) ?? '__unknown__'))
    : [`EMPTY:${moduleKey}`]
  const effectiveKeys = pairKeys.filter((token) => token !== '__unknown__')
  const syncKeys = effectiveKeys.length ? effectiveKeys : [`EMPTY:${moduleKey}`]

  const touchedTodos: RevisitTodo[] = []
  for (const pairKey of syncKeys) {
    // 同一配对键上一版出件标记为被本版取代（只链当前链头）。
    const previous = latestIssuanceForPair(store.issuances, moduleKey, pairKey, issuance.id)
    if (previous && previous.supersededBy === null) {
      previous.supersededBy = issuance.id
    }

    let todo = store.todos.find((item) => item.pairKey === pairKey)
    if (!todo) {
      todo = {
        id: `todo-${pairKey}`,
        pairKey,
        status: '待复核',
        route: null,
        location: null,
        documentIds: [],
        createdAt: nowIso(),
        updatedAt: nowIso(),
        lastEvent: '',
        receiptId: null,
      }
      store.todos.push(todo)
    }
    todo[moduleKey] = {
      issuanceId: issuance.id,
      seq,
      issuedAt: issuance.issuedAt,
      digest: issuance.digest,
      rowCount: issuance.rowCount,
    }
    todo.status = todo.status === '已完成' ? '已完成' : todo.documentIds.length ? '复核中' : '待复核'
    todo.updatedAt = issuance.issuedAt
    todo.lastEvent =
      `${moduleLabel(moduleKey)}复访清单第 ${seq} 版已出件（${issuance.rowCount} 行业务行，文件 ${issuance.filename}），结果已同步到点位复访待办`
    touchedTodos.push(todo)
  }

  saveRevisitStore(store)
  return {
    ok: true,
    message: `已按复访清单格式契约出件 ${issuance.filename}（第 ${seq} 版，${issuance.rowCount} 行，UTF-8 BOM），并同步到点位复访待办`,
    data: { artifact, issuance: cloneJson(issuance), todos: cloneJson(touchedTodos) },
  }
}

/* ------------------------------------------------------------------ */
/* 复核判定引擎：区分登记更正 / 出件后改动 / 空件 / 旧版失效            */
/* ------------------------------------------------------------------ */

/** 对一份领到的清单文本做完整判定（不写状态），供导入、复核与测试共用。 */
export function evaluateChecklistContent(input: {
  module?: string
  content: string
  filename?: string
}): Evaluation {
  const store = getRevisitStore()
  return evaluateAgainstStore(store.issuances, input)
}

function evaluateAgainstStore(
  issuances: IssuanceRecord[],
  input: { module?: string; content: string; filename?: string },
): Evaluation {
  const parsed = parseChecklistContent(input.content, { module: input.module, filename: input.filename })
  const fallbackModule: RevisitModuleKey | null =
    parsed.module ?? (isRevisitModuleKey(input.module ?? '') ? (input.module as RevisitModuleKey) : null)
  const filename = parsed.filename || input.filename || checklistFilename(fallbackModule ?? 'route')
  const digest = fingerprint(stripBom(input.content))

  if (!parsed.ok || !parsed.module) {
    return {
      verdict: 'header-mismatch',
      module: fallbackModule,
      filename,
      columns: parsed.columns,
      pairKeys: [],
      records: [],
      rowCount: parsed.rows.length,
      digest,
      matchedIssuance: null,
      latestIssuance: null,
      tamperDiffs: [],
      correctionDiffs: [],
      messages: [parsed.reason ?? '清单格式不符合复访契约，原文件虽可打开，但不能凭该份内容办理复访'],
    }
  }

  const moduleKey = parsed.module
  const records = rowsFromCsv(parsed.columns, parsed.rows)
  const pairKeys = uniqueOrdered(records.flatMap((row) => rowPairTokens(moduleKey, row)))
  const base: Evaluation = {
    verdict: 'unregistered',
    module: moduleKey,
    filename,
    columns: parsed.columns,
    pairKeys,
    records,
    rowCount: parsed.rows.length,
    digest,
    matchedIssuance: null,
    latestIssuance: null,
    tamperDiffs: [],
    correctionDiffs: [],
    messages: [],
  }

  // 空件：格式/BOM/表头都在，但没有业务行 —— 永远不能登为已确认。
  if (parsed.rows.length === 0) {
    const exactEmpty = issuances
      .filter((item) => item.module === moduleKey && item.digest === digest)
      .sort((a, b) => b.seq - a.seq)[0] ?? null
    return {
      ...base,
      verdict: 'empty',
      matchedIssuance: exactEmpty,
      messages: [
        `「${filename}」只有表头、没有任何业务行（空清单）；BOM 与列序保持契约格式，但空件不能复核登为已确认，也不能发出复访。`,
      ],
    }
  }

  // 1) 逐字节（正文指纹）完全一致：精确命中某一版出件。
  const exact = issuances
    .filter((item) => item.module === moduleKey && item.digest === digest)
    .sort((a, b) => b.seq - a.seq)[0] ?? null

  if (exact) {
    const latest = latestHeadForIssuance(issuances, exact)
    if (!latest || latest.id === exact.id) {
      return {
        ...base,
        verdict: 'current',
        matchedIssuance: exact,
        latestIssuance: exact,
        messages: [
          `「${filename}」与出件登记第 ${exact.seq} 版逐格一致（${exact.rowCount} 行业务行），为当前有效版本，可逐件复核通过。`,
        ],
      }
    }
    const correctionDiffs = diffDataRows(exact.columns, exact.dataRows, latest.dataRows)
    return {
      ...base,
      verdict: 'superseded',
      matchedIssuance: exact,
      latestIssuance: latest,
      correctionDiffs,
      messages: [
        `领到的「${filename}」与出件处第 ${exact.seq} 版完全一致，是未被改动的旧件；但同一配对的坐标/登记已在第 ${latest.seq} 版更正并重新出件。`,
        `旧件在出件处已失效，需先换领第 ${latest.seq} 版新件，不能沿用旧坐标办理复访。`,
        ...correctionDiffs.map((diff) => `原有登记更正：${describeDiff(diff)}`),
      ],
    }
  }

  // 2) 指纹不一致：按表头 + id 对齐找最接近的出件版，区分手工改动与登记更正。
  const candidates = issuances.filter(
    (item) => item.module === moduleKey && item.columns.length === parsed.columns.length,
  )
  let best: { issuance: IssuanceRecord; diffs: CellDiff[]; sharedIds: number; score: number } | null = null
  for (const issuance of candidates) {
    const diffs = diffDataRows(issuance.columns, issuance.dataRows, parsed.rows)
    const sharedIds = countSharedIds(issuance.dataRows, parsed.rows, parsed.columns)
    const score = diffs.length + Math.abs(issuance.rowCount - parsed.rows.length) * 2 - sharedIds * 0.01
    if (!best || score < best.score || (Math.abs(score - best.score) < 1e-9 && issuance.seq < best.issuance.seq)) {
      best = { issuance, diffs, sharedIds, score }
    }
  }

  if (!best || best.sharedIds === 0) {
    return {
      ...base,
      verdict: 'unregistered',
      messages: [
        `「${filename}」原格式仍可正常读取，但出件登记中找不到同表头、同业务编号的清单；不能凭该份内容办理复访。`,
      ],
    }
  }

  const latest = latestHeadForIssuance(issuances, best.issuance)
  const correctionDiffs = latest && latest.id !== best.issuance.id
    ? diffDataRows(best.issuance.columns, best.issuance.dataRows, latest.dataRows)
    : []

  // 数值逐格相同（例如被表格软件另存重排了引号）：按结构一致处理为对应版本。
  if (best.diffs.length === 0) {
    if (latest && latest.id !== best.issuance.id) {
      return {
        ...base,
        verdict: 'superseded',
        matchedIssuance: best.issuance,
        latestIssuance: latest,
        correctionDiffs,
        messages: [
          `「${filename}」内容与第 ${best.issuance.seq} 版出件逐格一致，但该版已被第 ${latest.seq} 版取代，旧件需先换件。`,
          ...correctionDiffs.map((diff) => `原有登记更正：${describeDiff(diff)}`),
        ],
      }
    }
    return {
      ...base,
      verdict: 'current',
      matchedIssuance: best.issuance,
      latestIssuance: best.issuance,
      messages: [`「${filename}」与第 ${best.issuance.seq} 版出件的业务内容逐格一致，为当前有效版本。`],
    }
  }

  const messages = [
    `「${filename}」原格式仍可读，但正文相对出件登记第 ${best.issuance.seq} 版存在出件后的手工改动（共 ${best.diffs.length} 格）；不能凭该份内容办理复访。`,
    ...best.diffs.map((diff) => `文件出件后的改动：${describeDiff(diff)}`),
  ]
  if (latest && latest.id !== best.issuance.id) {
    messages.push(
      `对照区分：第 ${best.issuance.seq} 版之后，出件处另有第 ${latest.seq} 版的*原有登记更正*（不是这份文件里的手改）；旧件已失效，须换领第 ${latest.seq} 版。`,
      ...correctionDiffs.map((diff) => `原有登记更正：${describeDiff(diff)}`),
    )
  }
  return {
    ...base,
    verdict: 'tampered',
    matchedIssuance: best.issuance,
    latestIssuance: latest && latest.id !== best.issuance.id ? latest : best.issuance,
    tamperDiffs: best.diffs,
    correctionDiffs,
    messages,
  }
}

/* ------------------------------------------------------------------ */
/* 领取 / 导入资料                                                     */
/* ------------------------------------------------------------------ */

/** 领取一份资料（上传回传的下载件、导入的 CSV，或直接领取出件登记原文）。 */
export function receiveChecklistContent(input: ReceiveInput): ActionOutcome<{ document: ReceivedDocument; todo: RevisitTodo; evaluation: Evaluation }> {
  if (!input.content || typeof input.content !== 'string') {
    return { ok: false, message: '没有收到清单文件内容' }
  }
  const store = getRevisitStore()
  const evaluation = evaluateAgainstStore(store.issuances, {
    module: input.module,
    content: input.content,
    filename: input.filename,
  })
  const moduleKey: RevisitModuleKey | null = evaluation.module ?? (isRevisitModuleKey(input.module ?? '') ? (input.module as RevisitModuleKey) : null)
  if (!moduleKey) {
    return { ok: false, message: evaluation.messages[0] ?? '无法识别该清单属于路线记录还是采样点位' }
  }

  let todo: RevisitTodo | undefined
  if (input.todoId) {
    todo = store.todos.find((item) => item.id === input.todoId)
  }
  if (!todo) {
    const primary = evaluation.records[0]
      ? primaryPairToken(moduleKey, evaluation.records[0])
      : evaluation.pairKeys[0] ?? null
    const pairKey = primary ?? `EMPTY:${moduleKey}`
    todo = store.todos.find((item) => item.pairKey === pairKey)
    if (!todo) {
      todo = {
        id: `todo-${pairKey}`,
        pairKey,
        status: '待复核',
        route: null,
        location: null,
        documentIds: [],
        createdAt: nowIso(),
        updatedAt: nowIso(),
        lastEvent: '',
        receiptId: null,
      }
      store.todos.push(todo)
    }
  }

  store.counters.document += 1
  const document: ReceivedDocument = {
    id: `doc-${store.counters.document}`,
    todoId: todo.id,
    module: moduleKey,
    filename: input.filename || checklistFilename(moduleKey),
    source: input.source ?? 'upload',
    content: input.content,
    digest: fingerprint(stripBom(input.content)),
    receivedAt: nowIso(),
    review: null,
  }
  store.documents.push(document)
  if (!todo.documentIds.includes(document.id)) {
    todo.documentIds.push(document.id)
  }
  todo.updatedAt = document.receivedAt
  todo.lastEvent = `点位经办已领到 ${document.filename}（${moduleLabel(moduleKey)}），等待逐件复核`
  saveRevisitStore(store)

  return {
    ok: true,
    message: `已领取资料 ${document.filename}，请执行逐件复核`,
    data: { document: cloneJson(document), todo: cloneJson(todo), evaluation: cloneJson(evaluation) },
  }
}

/** 从待办卡片直接领取该侧最新出件登记（与下载同一份原文）。 */
export function pullForTodo(todoId: string, module: RevisitModuleKey): ActionOutcome<{ document: ReceivedDocument }> {
  const store = getRevisitStore()
  const todo = store.todos.find((item) => item.id === todoId)
  if (!todo) return { ok: false, message: `找不到复访待办 ${todoId}` }
  const head = todo[module]
  if (!head) return { ok: false, message: `${moduleLabel(module)}还没有按复访契约出件，请先在${module === 'route' ? '路线记录' : '采样点位'}页出件` }
  const issuance = store.issuances.find((item) => item.id === head.issuanceId)
  if (!issuance) return { ok: false, message: '出件登记已不存在，请重新出件' }

  const received = receiveChecklistContent({
    module,
    content: issuance.content,
    filename: issuance.filename,
    source: 'issued-pull',
    todoId: todo.id,
  })
  if (!received.ok || !received.data) return { ok: false, message: received.message }
  return { ok: true, message: `已领取${moduleLabel(module)}第 ${issuance.seq} 版 ${issuance.filename}`, data: { document: received.data.document } }
}

/* ------------------------------------------------------------------ */
/* 逐件复核                                                            */
/* ------------------------------------------------------------------ */

/**
 * 对一份已领资料执行逐件复核，落复核结论。
 * 当前有效且非空 → 直接登为「复核通过」；空件/改动件/旧失效件只登记「已提出复核」
 * 与判定原因，绝不能登为已确认。
 */
export function submitDocumentReview(documentId: string): ActionOutcome<{ review: DocumentReview; evaluation: Evaluation }> {
  const store = getRevisitStore()
  const doc = store.documents.find((item) => item.id === documentId)
  if (!doc) return { ok: false, message: `找不到已领资料 ${documentId}` }

  const evaluation = evaluateAgainstStore(store.issuances, {
    module: doc.module,
    content: doc.content,
    filename: doc.filename,
  })
  const review: DocumentReview = {
    submittedAt: nowIso(),
    verdict: evaluation.verdict,
    state: evaluation.verdict === 'current' ? '复核通过' : '已提出复核',
    matchedIssuanceId: evaluation.matchedIssuance?.id ?? null,
    matchedSeq: evaluation.matchedIssuance?.seq ?? null,
    latestIssuanceId: evaluation.latestIssuance?.id ?? null,
    latestSeq: evaluation.latestIssuance?.seq ?? null,
    tamperDiffs: evaluation.tamperDiffs,
    correctionDiffs: evaluation.correctionDiffs,
    pairKeys: evaluation.pairKeys,
    messages: evaluation.messages,
    confirmedAt: evaluation.verdict === 'current' ? nowIso() : null,
  }
  doc.review = review

  const todo = store.todos.find((item) => item.id === doc.todoId)
  if (todo) {
    todo.updatedAt = review.submittedAt
    todo.lastEvent = `资料 ${doc.filename} 已提出逐件复核：${verdictLabel(review.verdict)}`
    if (todo.status === '待复核') todo.status = '复核中'
  }
  saveRevisitStore(store)

  return {
    ok: review.state === '复核通过',
    message: review.messages[0] ?? verdictLabel(review.verdict),
    data: { review: cloneJson(review), evaluation: cloneJson(evaluation) },
  }
}

/** 经办人工把某份资料登为复核确认；只有当前有效、非空、无改动的件允许。 */
export function confirmDocumentReview(documentId: string): ActionOutcome<{ review: DocumentReview }> {
  let store = getRevisitStore()
  let doc = store.documents.find((item) => item.id === documentId)
  if (!doc) return { ok: false, message: `找不到已领资料 ${documentId}` }
  if (!doc.review) {
    const submitted = submitDocumentReview(documentId)
    if (!submitted.ok && submitted.data?.review.state !== '已提出复核') {
      return { ok: false, message: submitted.message }
    }
    // submit 会重新读盘落盘，这里重新取一份，避免浏览器下拿到旧对象。
    store = getRevisitStore()
    doc = store.documents.find((item) => item.id === documentId)
    if (!doc?.review) return { ok: false, message: '逐件复核未完成，不能登为已确认' }
  }
  const review = doc.review!
  if (review.verdict === 'empty') {
    review.state = '复核不通过'
    saveRevisitStore(store)
    return { ok: false, message: '空清单没有业务行，复核空件不能登为已确认' }
  }
  if (review.verdict === 'tampered') {
    review.state = '复核不通过'
    saveRevisitStore(store)
    return { ok: false, message: '该文件正文在出件后被手工改动，原格式虽可读，但不能凭该份内容办理复访' }
  }
  if (review.verdict === 'superseded') {
    review.state = '复核不通过'
    saveRevisitStore(store)
    return { ok: false, message: `旧件在出件处已失效（现行第 ${review.latestSeq ?? '?'} 版），请先换件再复核` }
  }
  if (review.verdict === 'unregistered' || review.verdict === 'header-mismatch') {
    review.state = '复核不通过'
    saveRevisitStore(store)
    return { ok: false, message: '该清单查无有效出件登记或表头不符，不能复核确认' }
  }
  review.state = '复核通过'
  review.confirmedAt = nowIso()
  saveRevisitStore(store)
  return { ok: true, message: `资料 ${doc.filename} 已逐件复核通过并登账`, data: { review: cloneJson(review) } }
}

/* ------------------------------------------------------------------ */
/* 配套核对 + 明确确认 → 一笔复访 + 已办回执（幂等）                    */
/* ------------------------------------------------------------------ */

export interface PairingResult {
  ok: boolean
  token: string | null
  routeCodes: string[]
  locationCodes: string[]
  message: string
}

/** 核对同一次拟安排复访的路线清单与点位清单是否配套（共同配对编号）。 */
export function verifyTodoPairing(todoId: string): PairingResult {
  const store = getRevisitStore()
  const todo = store.todos.find((item) => item.id === todoId)
  if (!todo) return { ok: false, token: null, routeCodes: [], locationCodes: [], message: `找不到复访待办 ${todoId}` }
  const routeSource = chooseModuleSource(store, todo, 'route')
  const locationSource = chooseModuleSource(store, todo, 'location')
  const routeCodes = sourceCodes(routeSource, 'route')
  const locationCodes = sourceCodes(locationSource, 'location')
  if (!routeSource) return { ok: false, token: null, routeCodes, locationCodes, message: '路线侧还没有可核对的清单（先出件/领取并复核）' }
  if (!locationSource) return { ok: false, token: null, routeCodes, locationCodes, message: '点位侧还没有可核对的清单（先出件/领取并复核）' }
  const routeTokens = sourceTokens(routeSource)
  const locationTokens = sourceTokens(locationSource)
  const token = tokensIntersect(routeTokens, locationTokens)
  if (!token) {
    return {
      ok: false,
      token: null,
      routeCodes,
      locationCodes,
      message: `路线编号 ${routeCodes.join('、') || '—'} 与点位编号 ${locationCodes.join('、') || '—'} 没有共同配对编号，路线与点位不配套；不得拼接两份坐标`,
    }
  }
  return {
    ok: true,
    token,
    routeCodes,
    locationCodes,
    message: `配套核对通过：路线 ${routeCodes.join('、')} 与点位 ${locationCodes.join('、')} 同属配对 ${token} 的同一次复访`,
  }
}

/**
 * 点位经办实际确认完成一笔复访。
 * 闸门：显式确认 + 两侧资料都已逐件复核通过且为当前有效版 + 路线/点位配套。
 * 同一待办重复确认只返回此前回执（只办一次复访，不重复登回执）。
 */
export function confirmRevisit(input: ConfirmRevisitInput): ActionOutcome<{ receipt: RevisitReceipt; duplicated: boolean }> {
  if (!input.explicit) {
    return { ok: false, message: '请先核对路线与点位配套，并勾选/点击明确确认后，才可发出本次复访' }
  }
  const store = getRevisitStore()
  const todo = input.todoId
    ? store.todos.find((item) => item.id === input.todoId)
    : store.todos.find((item) => item.pairKey === input.pairKey)
  if (!todo) return { ok: false, message: '找不到对应的点位复访待办' }

  const existing = todo.receiptId ? store.receipts.find((receipt) => receipt.id === todo.receiptId) : null
  if (existing) {
    return {
      ok: true,
      duplicated: true,
      message: `本次复访已办理并留有回执 ${existing.id}，不重复登记`,
      data: { receipt: cloneJson(existing), duplicated: true },
    }
  }

  const routeDoc = pickGateDocument(store, todo, 'route')
  const locationDoc = pickGateDocument(store, todo, 'location')
  if (!routeDoc) {
    return { ok: false, message: '路线清单尚未逐件复核通过：空件、出件后改动件或已失效旧件都不能用于发出复访，请换领现行新件后复核' }
  }
  if (!locationDoc) {
    return { ok: false, message: '点位清单尚未逐件复核通过：请先完成采样点位清单的出件、领取与逐件复核' }
  }

  const routeEval = evaluateAgainstStore(store.issuances, { module: 'route', content: routeDoc.content, filename: routeDoc.filename })
  const locationEval = evaluateAgainstStore(store.issuances, { module: 'location', content: locationDoc.content, filename: locationDoc.filename })
  if (routeEval.verdict !== 'current') {
    return { ok: false, message: `路线资料不是当前有效版本（${verdictLabel(routeEval.verdict)}）：${routeEval.messages[0] ?? ''}` }
  }
  if (locationEval.verdict !== 'current') {
    return { ok: false, message: `点位资料不是当前有效版本（${verdictLabel(locationEval.verdict)}）：${locationEval.messages[0] ?? ''}` }
  }
  if (routeDoc.review?.state !== '复核通过' || locationDoc.review?.state !== '复核通过') {
    return { ok: false, message: '两侧资料都必须先完成逐件复核并登为复核通过' }
  }

  const pairing = verifyTodoPairing(todo.id)
  if (!pairing.ok || !pairing.token) {
    return { ok: false, message: pairing.message }
  }
  const token = pairing.token

  const routeRef = buildReceiptRef('route', routeDoc, routeEval, token)
  const locationRef = buildReceiptRef('location', locationDoc, locationEval, token)
  if (!routeRef || !locationRef) {
    return { ok: false, message: '回执留痕失败：无法从已核验清单中读取业务行' }
  }

  store.counters.receipt += 1
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const receiptId = `HF-${token}-${stamp}-${String(store.counters.receipt).padStart(3, '0')}`
  const confirmedAt = nowIso()
  const searchText = [
    receiptId, todo.id, todo.pairKey, token, input.operator ?? '点位经办', confirmedAt,
    routeRef.filename, routeRef.issuanceId ?? '', `第${routeRef.seq ?? ''}版`, routeRef.digest ?? '',
    routeRef.codes.join(' '), routeRef.adoptedCoordinate,
    routeRef.coordinateCells.map((cell) => `${cell.field}=${cell.value}`).join(' '),
    routeRef.rows.map((row) => Object.values(row).join(' ')).join(' '),
    locationRef.filename, locationRef.issuanceId ?? '', `第${locationRef.seq ?? ''}版`, locationRef.digest ?? '',
    locationRef.codes.join(' '), locationRef.adoptedCoordinate,
    locationRef.coordinateCells.map((cell) => `${cell.field}=${cell.value}`).join(' '),
    locationRef.rows.map((row) => Object.values(row).join(' ')).join(' '),
  ].join(' ')

  const receipt: RevisitReceipt = {
    id: receiptId,
    todoId: todo.id,
    pairKey: todo.pairKey,
    operator: input.operator ?? '点位经办',
    status: '已完成',
    confirmedAt,
    matchedToken: token,
    route: routeRef,
    location: locationRef,
    adoptedCoordinate: routeRef.adoptedCoordinate,
    searchText: searchText.toLowerCase(),
    gates: {
      routeReviewed: true,
      locationReviewed: true,
      pairingMatched: true,
      explicitConfirm: true,
    },
  }
  store.receipts.push(receipt)
  todo.status = '已完成'
  todo.receiptId = receipt.id
  todo.updatedAt = confirmedAt
  todo.lastEvent = `点位经办已明确确认并完成一笔复访，采用坐标 ${routeRef.adoptedCoordinate || '—'}，已办回执 ${receipt.id}`
  saveRevisitStore(store)

  return {
    ok: true,
    message: `复访 ${token} 已确认发出并完成登记，已办回执 ${receipt.id}（采用坐标：${routeRef.adoptedCoordinate || '见回执'}）`,
    data: { receipt: cloneJson(receipt), duplicated: false },
  }
}

/* ------------------------------------------------------------------ */
/* 回执查询 / 快照 / 重置                                              */
/* ------------------------------------------------------------------ */

export function getRevisitData(): RevisitSnapshot {
  return cloneSnapshot()
}

export function searchReceipts(query: { checklist?: string; coordinate?: string } = {}): RevisitReceipt[] {
  const snapshot = getRevisitSnapshot()
  const checklist = (query.checklist ?? '').trim().toLowerCase()
  const coordinate = (query.coordinate ?? '').trim().toLowerCase()
  return snapshot.receipts
    .filter((receipt) => {
      if (checklist && !receipt.searchText.includes(checklist)) return false
      if (coordinate && !receipt.searchText.includes(coordinate)) return false
      return true
    })
    .sort((a, b) => (a.confirmedAt < b.confirmedAt ? 1 : -1))
}

export function resetRevisit(): RevisitSnapshot {
  return resetStore()
}

export function verdictLabel(verdict: ReviewVerdictKind): string {
  switch (verdict) {
    case 'current':
      return '当前版本一致·复核通过'
    case 'superseded':
      return '旧件已失效·需先换件'
    case 'tampered':
      return '正文出件后被改动·不能办理'
    case 'empty':
      return '空清单·不能登为已确认'
    case 'unregistered':
      return '查无出件登记'
    case 'header-mismatch':
      return '表头格式不符'
  }
}

/* ------------------------------------------------------------------ */
/* 内部辅助                                                            */
/* ------------------------------------------------------------------ */

type ModuleSource =
  | { kind: 'document'; document: ReceivedDocument; evaluation: Evaluation }
  | { kind: 'issuance'; issuance: IssuanceRecord }
  | null

function chooseModuleSource(store: ReturnType<typeof getRevisitStore>, todo: RevisitTodo, module: RevisitModuleKey): ModuleSource {
  const docs = todo.documentIds
    .map((id) => store.documents.find((doc) => doc.id === id))
    .filter((doc): doc is ReceivedDocument => !!doc && doc.module === module)
    .sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : -1))
  // 优先已复核通过的领回件；否则取最新领到的资料；再退回待办头上的最新出件。
  const passed = docs.find((doc) => doc.review?.state === '复核通过')
  const doc = passed ?? docs[0]
  if (doc) {
    const evaluation = evaluateAgainstStore(store.issuances, { module, content: doc.content, filename: doc.filename })
    return { kind: 'document', document: doc, evaluation }
  }
  const head = todo[module]
  const issuance = head ? store.issuances.find((item) => item.id === head.issuanceId) : null
  return issuance ? { kind: 'issuance', issuance } : null
}

function sourceTokens(source: ModuleSource): string[] {
  if (!source) return []
  if (source.kind === 'document') return source.evaluation.pairKeys
  return source.issuance.pairKeys
}

function sourceCodes(source: ModuleSource, module: RevisitModuleKey): string[] {
  const field = module === 'route' ? '路线编号' : '点位编号'
  if (!source) return []
  if (source.kind === 'document') {
    return uniqueOrdered(source.evaluation.records.map((row) => String(row[field] ?? '')).filter(Boolean))
  }
  return uniqueOrdered(source.issuance.entries.map((row) => String(row[field] ?? '')).filter(Boolean))
}

/** 闸门用：挑一份已完成逐件复核且当前仍有效的资料。 */
function pickGateDocument(store: ReturnType<typeof getRevisitStore>, todo: RevisitTodo, module: RevisitModuleKey): ReceivedDocument | null {
  const docs = todo.documentIds
    .map((id) => store.documents.find((doc) => doc.id === id))
    .filter((doc): doc is ReceivedDocument => !!doc && doc.module === module)
    .sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : -1))
  return docs.find((doc) => doc.review?.state === '复核通过') ?? null
}

function buildReceiptRef(
  module: RevisitModuleKey,
  doc: ReceivedDocument,
  evaluation: Evaluation,
  token: string,
): ChecklistReceiptRef | null {
  const pairedRow =
    evaluation.records.find((row) => rowPairTokens(module, row).includes(token)) ?? evaluation.records[0] ?? null
  if (!pairedRow) return null
  const coordinate = selectAdoptedCoordinate(module, pairedRow)
  const columns = evaluation.columns
  const rows = evaluation.records.map((row) => {
    const record: Record<string, string> = {}
    for (const column of columns) {
      if (column === 'id') record[column] = String(row.id)
      else if (column === 'status') record[column] = String(row.status ?? '')
      else record[column] = String(row[column] ?? '')
    }
    return record
  })
  const codeField = module === 'route' ? '路线编号' : '点位编号'
  const codes = uniqueOrdered(
    evaluation.records
      .filter((row) => rowPairTokens(module, row).includes(token))
      .map((row) => String(row[codeField] ?? ''))
      .filter(Boolean),
  )
  const matched = evaluation.matchedIssuance
  return {
    module,
    filename: doc.filename || checklistFilename(module),
    issuanceId: matched?.id ?? doc.review?.matchedIssuanceId ?? null,
    seq: matched?.seq ?? doc.review?.matchedSeq ?? null,
    contractVersion: REVISIT_CONTRACT_VERSION,
    digest: evaluation.digest,
    receivedDocumentId: doc.id,
    receivedAt: doc.receivedAt,
    source: doc.source,
    pairKeys: evaluation.pairKeys,
    codes,
    coordinateCells: coordinate ? [{ field: coordinate.field, value: coordinate.value }] : [],
    adoptedCoordinate: coordinate?.value ?? '',
    rows,
  }
}

function latestIssuanceForPair(
  issuances: IssuanceRecord[],
  module: RevisitModuleKey,
  pairKey: string,
  excludeId?: string,
): IssuanceRecord | null {
  return issuances
    .filter((item) => item.module === module && item.id !== excludeId && item.pairKeys.includes(pairKey))
    .sort((a, b) => b.seq - a.seq)[0] ?? null
}

function latestHeadForIssuance(issuances: IssuanceRecord[], issuance: IssuanceRecord): IssuanceRecord | null {
  // 找该配对键当前的链头（包含本版）：若本版就是序号最大的一版，则为 current。
  const heads = issuance.pairKeys
    .map((key) => latestIssuanceForPair(issuances, issuance.module, key))
    .filter((item): item is IssuanceRecord => !!item)
    .sort((a, b) => b.seq - a.seq)
  return heads[0] ?? null
}

function countSharedIds(expected: string[][], actual: string[][], columns: string[]): number {
  const idIndex = columns.indexOf('id')
  const ids = new Set(expected.map((row) => String(row[idIndex] ?? '')))
  return actual.filter((row) => ids.has(String(row[idIndex] ?? ''))).length
}

function uniqueOrdered(values: string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value)
      result.push(value)
    }
  }
  return result
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

/**
 * 程序化入口：便于浏览器内 page.evaluate 场景编排，也便于外部脚本/测试直接调用。
 * 仅在浏览器环境挂载；Node 下不执行。
 */
if (typeof window !== 'undefined') {
  ;(globalThis as unknown as { __fieldSamplerRevisit?: unknown }).__fieldSamplerRevisit = {
    issueChecklist,
    evaluateChecklistContent,
    receiveChecklistContent,
    pullForTodo,
    submitDocumentReview,
    confirmDocumentReview,
    verifyTodoPairing,
    confirmRevisit,
    getRevisitData,
    searchReceipts,
    resetRevisit,
    verdictLabel,
  }
}
