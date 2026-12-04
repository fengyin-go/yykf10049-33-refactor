/**
 * 点位复访业务的本地持久化：出件登记、复访待办、已领资料复核记录、已办回执。
 *
 * 与既有 `field-sampler:entries`（业务记录）分开存放，使用独立键
 * `field-sampler:revisit`。浏览器里走 localStorage；Node/测试环境下降级为
 * 进程内内存，保证同一套服务函数可以直接被脚本与单测调用。
 */

import type { EntryRow } from './types'
import type { CellDiff, RevisitModuleKey } from '../domain/revisit/contract'

export const REVISIT_STORAGE_KEY = 'field-sampler:revisit'
export const REVISIT_SCHEMA_VERSION = 1

/** 出件登记：路线页/点位页每次按契约出件都留一版，旧版不删除，只标记被新版取代。 */
export interface IssuanceRecord {
  id: string
  module: RevisitModuleKey
  /** 同一模块内的出件序号（第 N 版）。 */
  seq: number
  contractVersion: string
  filename: string
  columns: string[]
  /** 含 BOM 的出件原文。 */
  content: string
  digest: string
  rowCount: number
  /** 出件时的业务行快照（只含本模块字段）。 */
  entries: EntryRow[]
  dataRows: string[][]
  /** 本件覆盖的配对 token（R4 等）。 */
  pairKeys: string[]
  issuedAt: string
  /** 被哪个更新的出件取代（同一配对的登记更正）；null 表示当前版。 */
  supersededBy: string | null
  note?: string
}

export type ReviewVerdictKind =
  | 'current' // 领回件与当前最新出件逐格一致
  | 'superseded' // 领回件与某旧版出件一致，但该版已被登记更正取代（需换件）
  | 'tampered' // 格式可读，但正文与任何出件登记都不完全一致（出件后被改动）
  | 'empty' // 空清单（只有表头/BOM）
  | 'unregistered' // 格式可读，但出件登记中查无此件
  | 'header-mismatch' // 表头/文件名不符合契约

export type ReviewState = '待复核' | '已提出复核' | '复核通过' | '复核不通过'

export interface DocumentReview {
  submittedAt: string
  verdict: ReviewVerdictKind
  state: ReviewState
  matchedIssuanceId: string | null
  matchedSeq: number | null
  latestIssuanceId: string | null
  latestSeq: number | null
  /** 领回件相对其所对照出件版的正文差异（出件后的改动）。 */
  tamperDiffs: CellDiff[]
  /** 旧出件版 → 现行新版的差异（出件处原有登记的更正）。 */
  correctionDiffs: CellDiff[]
  pairKeys: string[]
  messages: string[]
  confirmedAt: string | null
}

/** 点位经办已领到的一份资料（下载件回传、文件导入或直接领取出件登记）。 */
export interface ReceivedDocument {
  id: string
  todoId: string
  module: RevisitModuleKey
  filename: string
  source: 'upload' | 'download-return' | 'issued-pull'
  /** 领到的文件原文（可能被手工改过一个数字）。 */
  content: string
  digest: string
  receivedAt: string
  review: DocumentReview | null
}

export interface ModuleHead {
  issuanceId: string
  seq: number
  issuedAt: string
  digest: string
  rowCount: number
}

export type TodoStatus = '待复核' | '复核中' | '待发出' | '已完成'

/** 点位复访待办：一个配对编号（如 R4）对应一次拟安排的复访，全程只此一条。 */
export interface RevisitTodo {
  id: string
  /** 配对键，如 R4；空清单使用 EMPTY:<module> 兜底桶。 */
  pairKey: string
  status: TodoStatus
  route: ModuleHead | null
  location: ModuleHead | null
  documentIds: string[]
  createdAt: string
  updatedAt: string
  /** 最近一次同步/复核的人话说明，回查待办时直接可见。 */
  lastEvent: string
  /** 完成后指向已办回执；幂等依据之一。 */
  receiptId: string | null
}

export interface ChecklistReceiptRef {
  module: RevisitModuleKey
  filename: string
  issuanceId: string | null
  seq: number | null
  contractVersion: string
  digest: string | null
  receivedDocumentId: string
  receivedAt: string
  source: string
  pairKeys: string[]
  /** 编号字段原值，如 R4。 */
  codes: string[]
  /** 采用坐标留痕：坐标字段 → 该份清单里的原值（单一来源，不拼接）。 */
  coordinateCells: { field: string; value: string }[]
  /** 最终采用的坐标格值（东侧坐标优先）。 */
  adoptedCoordinate: string
  /** 领取清单的完整业务行快照，回执可按清单与坐标查回。 */
  rows: Record<string, string>[]
}

export interface RevisitReceipt {
  id: string
  todoId: string
  pairKey: string
  operator: string
  status: '已完成'
  confirmedAt: string
  matchedToken: string
  route: ChecklistReceiptRef
  location: ChecklistReceiptRef
  /** 顶层采用坐标（路线东侧坐标），便于按坐标查回。 */
  adoptedCoordinate: string
  /** 可检索文本：领取的清单名/版本/编号 + 全部字段值 + 采用坐标。 */
  searchText: string
  gates: {
    routeReviewed: boolean
    locationReviewed: boolean
    pairingMatched: boolean
    explicitConfirm: boolean
  }
}

export interface RevisitStoreData {
  schemaVersion: number
  issuances: IssuanceRecord[]
  todos: RevisitTodo[]
  documents: ReceivedDocument[]
  receipts: RevisitReceipt[]
  seq: Record<string, number>
  counters: { issuance: number; document: number; receipt: number }
}

export interface RevisitSnapshot extends RevisitStoreData {}

function emptyData(): RevisitStoreData {
  return {
    schemaVersion: REVISIT_SCHEMA_VERSION,
    issuances: [],
    todos: [],
    documents: [],
    receipts: [],
    seq: {},
    counters: { issuance: 0, document: 0, receipt: 0 },
  }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

const memory: { data: RevisitStoreData } = { data: emptyData() }

function hasLocalStorage(): boolean {
  return typeof window !== 'undefined' && !!window.localStorage
}

function read(): RevisitStoreData {
  if (!hasLocalStorage()) {
    return memory.data
  }
  const raw = window.localStorage.getItem(REVISIT_STORAGE_KEY)
  if (!raw) {
    memory.data = emptyData()
    return memory.data
  }
  try {
    const parsed = JSON.parse(raw) as Partial<RevisitStoreData>
    return { ...emptyData(), ...parsed, counters: { ...emptyData().counters, ...(parsed.counters ?? {}) } }
  } catch {
    memory.data = emptyData()
    return memory.data
  }
}

/** 取当前状态的可读写引用（服务层在一次动作内读完改完再 save）。 */
export function getRevisitStore(): RevisitStoreData {
  return read()
}

/** 持久化；浏览器外（Node 脚本）只写内存。 */
export function saveRevisitStore(data: RevisitStoreData): void {
  memory.data = data
  if (hasLocalStorage()) {
    window.localStorage.setItem(REVISIT_STORAGE_KEY, JSON.stringify(data))
  }
}

/** 供界面/脚本读取快照（深拷贝，避免视图直接改状态）。 */
export function getRevisitSnapshot(): RevisitSnapshot {
  return clone(read())
}

/** 清空复访业务状态（回到无待办/无回执），测试与「重置」按钮使用。 */
export function resetRevisitState(): RevisitSnapshot {
  const data = emptyData()
  saveRevisitStore(data)
  return clone(data)
}

export function revisitStorageKey(): string {
  return REVISIT_STORAGE_KEY
}
