/**
 * CSV 共用写法：转义、拼装、回读、指纹都只在这一份里实现。
 *
 * 既有导出（local-service.exportEntries）与路线/点位的「复访清单格式契约」
 * （domain/revisit/contract）都必须走这里，保证文件名、表头顺序、UTF-8 BOM
 * 与转义结果完全一致，且 CSV 转义规则只有一份。
 */

/**  UTF-8 BOM：让 Excel / WPS / LibreOffice 等表格软件直接识别中文编码。 */
export const CSV_BOM = String.fromCharCode(0xfeff)

/**
 * 唯一的 CSV 单元格转义规则（与历史导出逐字节保持一致）：
 * 1. null/undefined 视为空字符串；
 * 2. 所有单元格统一用双引号包裹；
 * 3. 单元格内部的双引号翻倍（""）；
 * 4. 以 = + @ - 开头的内容会被表格软件当公式，前置一个单引号做防护。
 */
export function escapeCsvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) {
    text = `'${text}`
  }
  return `"${text.replace(/"/g, '""')}"`
}

/** 把一行单元格按同一条转义规则拼成 CSV 行。 */
export function encodeCsvRow(cells: readonly unknown[]): string {
  return cells.map(escapeCsvCell).join(',')
}

/**
 * 生成带 UTF-8 BOM 的完整 CSV 文本。
 * columns 为表头顺序，rows 为业务行（每行按表头顺序给出原始值）。
 */
export function buildCsv(columns: readonly string[], rows: ReadonlyArray<readonly unknown[]>): string {
  const lines = [encodeCsvRow(columns)]
  for (const row of rows) {
    lines.push(encodeCsvRow(row))
  }
  return `${CSV_BOM}${lines.join('\n')}`
}

/** 去掉可能存在的 BOM（解析/指纹前使用）。 */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * 回读 CSV：支持双引号包裹、"" 转义、引号内的逗号与换行、CRLF/LF。
 * 返回二维字符串数组（不做类型转换），可与生成端做逐格往返比对。
 */
export function parseCsv(text: string): string[][] {
  const input = stripBom(text)
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') {
        i += 1
      }
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else {
      field += ch
    }
  }

  // 最后一行（文件没有以换行结尾时）。
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

/**
 * 稳定内容指纹（FNV-1a 32 位），用于出件件与领回件的快速一致性比对。
 * 纯字符串、同步、浏览器与 Node 均可运行。
 */
export function fingerprint(input: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}
