/**
 * 路线记录 / 采样点位的「复访清单格式契约」。
 *
 * 契约只负责*内容生成与格式规则*（纯函数，不碰 localStorage、不触发下载）：
 *  - 文件名沿用既有生成规则：`<moduleKey>.csv`（route.csv / location.csv）；
 *  - 表头顺序沿用既有导出：`id, ...模块字段, status`；
 *  - UTF-8 BOM 与 CSV 转义全部来自 data/csv.ts 这一份共用写法。
 *
 * 「出件」（登记版本、同步待办、落回执、触发下载）在 api/revisit-service.ts，
 * 与这里的内容生成拆开。
 */

import { MODULE_BY_KEY } from '../../data/modules'
import type { EntryRow } from '../../data/types'
import { buildCsv, fingerprint, parseCsv, stripBom } from '../../data/csv'

export const REVISIT_CONTRACT_VERSION = 'revisit-checklist/1'

export const REVISIT_MODULE_KEYS = ['route', 'location'] as const
export type RevisitModuleKey = (typeof REVISIT_MODULE_KEYS)[number]

export function isRevisitModuleKey(key: string): key is RevisitModuleKey {
  return (REVISIT_MODULE_KEYS as readonly string[]).includes(key)
}

/** 两处共用的文件名规则：与既有导出 `${meta.key}.csv` 完全一致。 */
export function checklistFilename(key: string): string {
  return `${key}.csv`
}

/** 两处共用的表头顺序：与既有导出 `['id', ...meta.fields, 'status']` 完全一致。 */
export function checklistColumns(key: string): string[] {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) throw new Error(`没有登记名为 ${key} 的业务模块`)
  return ['id', ...meta.fields, 'status']
}

/** 配对用的编号字段：路线看路线编号，点位看点位编号。 */
export function codeFieldOf(key: RevisitModuleKey | string): string {
  return key === 'route' ? '路线编号' : '点位编号'
}

/** 坐标类字段（用于「采用坐标」的单一来源留痕与检索）。 */
export function coordinateFieldsOf(key: RevisitModuleKey | string): string[] {
  const meta = MODULE_BY_KEY.get(String(key))
  return (meta?.fields ?? []).filter((field) => field.includes('坐标') || field.includes('经纬度'))
}

export interface ChecklistArtifact {
  module: RevisitModuleKey
  contractVersion: string
  filename: string
  columns: string[]
  /** 含 BOM 的完整出件文本（下载件原文）。 */
  content: string
  /** 去掉 BOM 的正文。 */
  body: string
  /** 业务行数（不含表头）；空结果时为 0，表头/BOM 仍在。 */
  rowCount: number
  /** 与 columns 对齐的业务行原始值（未做 CSV 转义）。 */
  dataRows: string[][]
  /** 生成时使用的业务记录快照（只含本模块自己的行与字段）。 */
  entries: EntryRow[]
  /** 正文指纹，用于出件件与领回件的精确比对。 */
  digest: string
  /** 本行/本件涉及的配对编号 token（如 R4），按出现顺序去重。 */
  pairKeys: string[]
  generatedAt: string
}

/**
 * 内容生成（契约的一半）：把某一模块自己的业务行生成复访清单文本。
 * 两页独立调用，互不携带对方的业务行或字段。
 */
export function generateChecklist(key: string, rows: EntryRow[], now: string = new Date().toISOString()): ChecklistArtifact {
  if (!isRevisitModuleKey(key)) {
    throw new Error(`复访清单格式契约只支持路线记录与采样点位，收到：${key}`)
  }
  const moduleKey = key
  const meta = MODULE_BY_KEY.get(key)!
  const columns = checklistColumns(key)
  const dataRows = rows.map((row) => [
    String(row.id),
    ...meta.fields.map((field) => String(row[field] ?? '')),
    String(row.status ?? ''),
  ])
  const contentWithBom = buildCsv(columns, dataRows)
  const textWithoutBom = stripBom(contentWithBom)
  const pairKeys = uniqueStrings(rows.flatMap((row) => rowPairTokens(moduleKey, row)))
  return {
    module: moduleKey,
    contractVersion: REVISIT_CONTRACT_VERSION,
    filename: checklistFilename(key),
    columns,
    /** 含 BOM 的完整出件文本（下载件原文）。 */
    content: contentWithBom,
    /** 去掉 BOM 的正文。 */
    body: textWithoutBom,
    rowCount: rows.length,
    dataRows,
    entries: rows.map((row) => ({ ...row })),
    digest: fingerprint(textWithoutBom),
    pairKeys,
    generatedAt: now,
  }
}

export interface ParsedChecklist {
  ok: boolean
  module: RevisitModuleKey | null
  filename: string
  columns: string[]
  rows: string[][]
  headerMatched: boolean
  reason?: string
}

/** 回读一份领到的清单文本：格式始终按同一套 CSV 规则解析；正文改一位不影响可读性。 */
export function parseChecklistContent(
  content: string,
  hint?: { module?: string; filename?: string },
): ParsedChecklist {
  const filename = hint?.filename ?? ''
  const table = parseCsv(content)
  const columns = table[0] ?? []
  const rows = table.slice(1)

  let module: RevisitModuleKey | null = null
  if (hint?.module && isRevisitModuleKey(hint.module)) {
    module = hint.module
  } else {
    const fromName = /^(route|location)\.csv$/i.exec(filename.trim())?.[1]?.toLowerCase()
    if (fromName && isRevisitModuleKey(fromName)) {
      module = fromName
    } else {
      for (const key of REVISIT_MODULE_KEYS) {
        if (arraysEqual(columns, checklistColumns(key))) {
          module = key
          break
        }
      }
    }
  }

  if (!module) {
    return {
      ok: false,
      module: null,
      filename,
      columns,
      rows,
      headerMatched: false,
      reason: '无法识别复访清单的文件名或表头顺序',
    }
  }

  const expected = checklistColumns(module)
  const headerMatched = arraysEqual(columns, expected)
  if (!headerMatched) {
    return {
      ok: false,
      module,
      filename,
      columns,
      rows,
      headerMatched: false,
      reason: `表头顺序与${module === 'route' ? '路线' : '点位'}复访清单契约不一致`,
    }
  }
  return { ok: true, module, filename, columns, rows, headerMatched: true }
}

/** 把回读的字符串行按表头还原成记录（id 转回数字），供配对/坐标留痕。 */
export function rowsFromCsv(columns: string[], rows: string[][]): EntryRow[] {
  return rows.map((cells) => {
    const record: EntryRow = { id: Number(cells[0]) || 0, status: cells[columns.length - 1] ?? '', pending: false, abnormal: false }
    columns.forEach((column, index) => {
      if (column !== 'id' && column !== 'status') {
        record[column] = cells[index] ?? ''
      }
    })
    return record
  })
}

/* ------------------------------------------------------------------ */
/* 配对编号                                                            */
/* ------------------------------------------------------------------ */

const TOKEN_RE = /[A-Za-z]{1,8}[-_]?\d{1,4}[A-Za-z]?/g

/** 规范化配对 token：大写并去掉连字符/下划线/空白，R4 与 r-4 视为同一个。 */
export function normalizeToken(token: string): string {
  return token.toUpperCase().replace(/[-_\s]/g, '')
}

/** 从一段文本里抽取形如 R4 / LOCA-0001 / E116 的编号 token（去重、保序）。 */
export function extractPairTokens(value: string): string[] {
  const found = value.match(TOKEN_RE) ?? []
  return uniqueStrings(found.map(normalizeToken))
}

/** 取一条业务记录里*主配对编号*：优先编号字段（路线编号/点位编号）中的 token。 */
export function primaryPairToken(key: RevisitModuleKey | string, row: EntryRow): string | null {
  const codeValue = String(row[codeFieldOf(key)] ?? '')
  const fromCode = extractPairTokens(codeValue)
  if (fromCode.length) return fromCode[0]
  const all = rowPairTokens(key, row)
  return all[0] ?? null
}

/** 一条记录在所有字段中出现的配对 token（覆盖「R4 东侧坐标」这类把编号写进坐标/附注的情况）。 */
export function rowPairTokens(key: RevisitModuleKey | string, row: EntryRow): string[] {
  const tokens: string[] = []
  const code = String(row[codeFieldOf(key)] ?? '')
  tokens.push(...extractPairTokens(code))
  for (const [field, value] of Object.entries(row)) {
    if (field === 'id') continue
    if (field === codeFieldOf(key)) continue
    tokens.push(...extractPairTokens(String(value ?? '')))
  }
  return uniqueStrings(tokens)
}

export function tokensIntersect(a: readonly string[], b: readonly string[]): string | null {
  const set = new Set(b)
  return a.find((token) => set.has(token)) ?? null
}

/* ------------------------------------------------------------------ */
/* 坐标采用与逐格差异                                                  */
/* ------------------------------------------------------------------ */

export interface CoordinateCell {
  field: string
  value: string
}

/** 取出一条记录里所有坐标类字段的值（只来自该模块自己的字段）。 */
export function coordinateCellsOfRow(key: RevisitModuleKey | string, row: EntryRow): CoordinateCell[] {
  return coordinateFieldsOf(key)
    .map((field) => ({ field, value: String(row[field] ?? '') }))
    .filter((cell) => cell.value.trim() !== '')
}

/**
 * 选定「东侧坐标」作为采用坐标：
 * 1. 字段名或值里明确标注「东」的坐标格；
 * 2. 路线默认取终点坐标（东端），点位取经纬度值；
 * 3. 否则取第一个非空坐标格。
 * 全程只取*同一份已核验清单*里的一个格子，绝不拼接两份坐标。
 */
export function selectAdoptedCoordinate(key: RevisitModuleKey | string, row: EntryRow): CoordinateCell | null {
  const cells = coordinateCellsOfRow(key, row)
  if (!cells.length) return null
  const marked = cells.find((cell) => cell.field.includes('东') || cell.value.includes('东'))
  if (marked) return marked
  if (key === 'route') {
    const end = cells.find((cell) => cell.field === '终点坐标')
    if (end) return end
    const start = cells.find((cell) => cell.field === '起点坐标')
    if (start) return start
  } else {
    const lngLat = cells.find((cell) => cell.field === '经纬度值')
    if (lngLat) return lngLat
  }
  return cells[0]
}

export interface CellDiff {
  /** 表头列名。 */
  column: string
  /** 该行的 id 列值（用于定位业务行）。 */
  rowId: string
  /** 改动前的值（出件登记值）。 */
  before: string
  /** 改动后的值（领回件里的值）。 */
  after: string
}

/**
 * 按 id 对齐两份同契约 CSV 的业务行，逐格比较，返回差异。
 * 用于区分「出件后的手工改动」与「出件处的登记更正」。
 */
export function diffDataRows(columns: string[], expected: string[][], actual: string[][]): CellDiff[] {
  const idIndex = columns.indexOf('id')
  const indexByColumn = new Map(columns.map((column, index) => [column, index]))
  const expectedById = new Map<string, string[]>()
  for (const row of expected) {
    expectedById.set(String(row[idIndex] ?? ''), row)
  }
  const diffs: CellDiff[] = []
  for (const actualRow of actual) {
    const rowId = String(actualRow[idIndex] ?? '')
    const expectedRow = expectedById.get(rowId)
    if (!expectedRow) {
      columns.forEach((column, index) => {
        if (column === 'id') return
        const after = actualRow[index] ?? ''
        if (after !== '') diffs.push({ column, rowId, before: '', after })
      })
      continue
    }
    columns.forEach((column, index) => {
      if (column === 'id' || column === 'status') {
        // 状态列随业务流转可能变化，复核坐标/字段改动时不纳入正文改动判定。
        return
      }
      const before = expectedRow[index] ?? ''
      const after = actualRow[index] ?? ''
      if (before !== after) {
        diffs.push({ column, rowId, before, after })
      }
    })
  }
  return diffs
}

/** 把差异整理成一句可展示的中文描述。 */
export function describeDiff(diff: CellDiff): string {
  return `${diff.rowId ? `编号行 ${diff.rowId} 的 ` : ''}「${diff.column}」：${diff.before === '' ? '（空）' : diff.before} → ${diff.after === '' ? '（空）' : diff.after}`
}

function uniqueStrings(values: string[]): string[] {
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

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}
