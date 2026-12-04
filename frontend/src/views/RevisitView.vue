<template>
  <section class="page revisit-page" data-testid="revisit-page">
    <header class="page-head">
      <div>
        <h2>点位复访待办</h2>
        <p class="page-desc">
          路线记录与采样点位共用复访清单格式契约出件；路线出件结果同步到这里。点位经办对已领资料逐件复核，
          只有核对路线与点位配套并明确确认后，才可发出原复访。
        </p>
      </div>
      <div class="page-actions">
        <button class="btn" data-testid="revisit-refresh" type="button" @click="reload">刷新待办</button>
        <button class="btn ghost" data-testid="revisit-reset" type="button" @click="onReset">清空复访数据</button>
      </div>
    </header>

    <div class="tab-bar" role="tablist">
      <button
        :class="['tab-btn', { active: tab === 'todo' }]"
        data-testid="tab-todo"
        role="tab"
        type="button"
        @click="tab = 'todo'"
      >
        复访待办（{{ snapshot.todos.length }}）
      </button>
      <button
        :class="['tab-btn', { active: tab === 'receipts' }]"
        data-testid="tab-receipts"
        role="tab"
        type="button"
        @click="openReceipts"
      >
        已办回执（{{ snapshot.receipts.length }}）
      </button>
    </div>

    <p v-if="flash" :class="['flash', flash.kind]" data-testid="revisit-message" role="status">{{ flash.text }}</p>

    <!-- ============================ 待办 / 复核 ============================ -->
    <div v-if="tab === 'todo'">
      <div class="panel console-panel" data-testid="import-console">
        <div class="console-title">领取 / 导入已领清单</div>
        <p class="hint">
          选择从路线页或点位页下载回来的 CSV（文件名 route.csv / location.csv，含 UTF-8 BOM）。
          正文若被手工改过，原格式仍可读取，但逐件复核会标出「出件后的改动」，且不能凭该份内容办理复访。
        </p>
        <div class="console-actions">
          <label class="btn file-btn" data-testid="global-import-route-label">
            导入路线文件 route.csv
            <input
              data-testid="global-file-route"
              type="file"
              accept=".csv,text/csv"
              @change="onGlobalFile($event, 'route')"
            />
          </label>
          <label class="btn file-btn" data-testid="global-import-location-label">
            导入点位文件 location.csv
            <input
              data-testid="global-file-location"
              type="file"
              accept=".csv,text/csv"
              @change="onGlobalFile($event, 'location')"
            />
          </label>
          <button class="btn" data-testid="pull-latest-route" type="button" @click="pullLatest('route')">
            领取最新路线出件
          </button>
          <button class="btn" data-testid="pull-latest-location" type="button" @click="pullLatest('location')">
            领取最新点位出件
          </button>
        </div>
      </div>

      <div class="stat-row">
        <article class="stat-card">
          <span class="stat-label">复访待办</span>
          <strong class="stat-value">{{ snapshot.todos.length }}</strong>
        </article>
        <article class="stat-card">
          <span class="stat-label">已领资料</span>
          <strong class="stat-value">{{ snapshot.documents.length }}</strong>
        </article>
        <article class="stat-card">
          <span class="stat-label">已提出复核</span>
          <strong class="stat-value">{{ reviewedCount }}</strong>
        </article>
        <article class="stat-card">
          <span class="stat-label">待换件 / 改动拦截</span>
          <strong class="stat-value">{{ blockedCount }}</strong>
        </article>
        <article class="stat-card">
          <span class="stat-label">已办回执</span>
          <strong class="stat-value">{{ snapshot.receipts.length }}</strong>
        </article>
      </div>

      <div v-if="!snapshot.todos.length" class="panel empty-panel" data-testid="todo-empty">
        暂无复访待办。请先到「路线记录」或「采样点位」页面点击「复访清单出件」，出件结果会同步到这里。
      </div>

      <article
        v-for="todo in sortedTodos"
        :key="todo.id"
        class="panel todo-card"
        :data-testid="`todo-card-${todo.pairKey}`"
        :data-status="todo.status"
      >
        <header class="todo-head">
          <div class="todo-heading">
            <h3>
              同一次拟安排复访 · 配对编号
              <span class="pair-key" data-testid="todo-pair-key">{{ todo.pairKey }}</span>
            </h3>
            <p class="todo-event" data-testid="todo-event">{{ todo.lastEvent || '待路线/点位出件并同步' }}</p>
          </div>
          <span
            class="status-badge"
            :class="`status-${todo.status}`"
            :data-testid="`todo-status-${todo.pairKey}`"
            :data-status="todo.status"
          >
            {{ todo.status }}
          </span>
        </header>

        <div class="todo-sides">
          <section v-for="side in sides" :key="side.key" class="side-panel" :data-testid="`side-${side.key}-${todo.pairKey}`">
            <h4>{{ side.label }}清单 <code>{{ side.key }}.csv</code></h4>

            <div v-if="todo[side.key]" class="head-info" :data-testid="`head-${side.key}-${todo.pairKey}`">
              <div>
                出件第 <strong>{{ todo[side.key]!.seq }}</strong> 版 · {{ formatTime(todo[side.key]!.issuedAt) }} ·
                {{ todo[side.key]!.rowCount }} 行业务行 · 指纹 {{ shortDigest(todo[side.key]!.digest) }}
              </div>
              <div class="coord-preview" :data-testid="`coord-${side.key}-${todo.pairKey}`">
                登记坐标：{{ coordinatePreview(todo, side.key) || '—' }}
              </div>
            </div>
            <div v-else class="muted small-text">该侧尚未按复访契约出件</div>

            <div class="side-actions">
              <button
                class="btn small"
                :data-testid="`pull-${side.key}-${todo.pairKey}`"
                type="button"
                @click="onPull(todo, side.key)"
              >
                领取该侧已出件
              </button>
              <label class="btn small file-btn">
                导入该侧文件
                <input
                  :data-testid="`upload-${side.key}-${todo.pairKey}`"
                  type="file"
                  accept=".csv,text/csv"
                  @change="onCardFile($event, todo.id, side.key)"
                />
              </label>
            </div>

            <div class="doc-list">
              <article
                v-for="doc in docsOf(todo.id, side.key)"
                :key="doc.id"
                class="doc-card"
                :data-testid="`doc-${doc.id}`"
                :data-verdict="doc.review?.verdict ?? 'unreviewed'"
                :data-review-state="doc.review?.state ?? '待复核'"
              >
                <div class="doc-title-line">
                  <strong class="doc-filename">{{ doc.filename }}</strong>
                  <span class="tag">{{ sourceLabel(doc.source) }}</span>
                  <span class="muted small-text">领取于 {{ formatTime(doc.receivedAt) }}</span>
                  <span class="tag" :data-testid="`doc-state-${doc.id}`">{{ doc.review?.state ?? '待复核' }}</span>
                  <span
                    v-if="doc.review"
                    class="verdict-badge"
                    :class="`verdict-${doc.review.verdict}`"
                    :data-testid="`doc-verdict-${doc.id}`"
                  >
                    {{ verdictLabel(doc.review.verdict) }}
                  </span>
                </div>

                <ul v-if="doc.review" class="review-messages">
                  <li v-for="(message, index) in doc.review.messages" :key="index">{{ message }}</li>
                </ul>

                <div
                  v-if="doc.review?.tamperDiffs?.length"
                  class="diff-block tamper"
                  :data-testid="`tamper-${doc.id}`"
                >
                  <div class="diff-title">文件在出件后的改动（逐格比对，不得据此办理）</div>
                  <div v-for="(diff, index) in doc.review.tamperDiffs" :key="`tamper-${index}`" class="diff-line">
                    {{ describeDiff(diff) }}
                  </div>
                </div>
                <div
                  v-if="doc.review?.correctionDiffs?.length"
                  class="diff-block correction"
                  :data-testid="`correction-${doc.id}`"
                >
                  <div class="diff-title">出件处原有登记的更正（旧版 → 现行新版，属合法更正）</div>
                  <div v-for="(diff, index) in doc.review.correctionDiffs" :key="`correction-${index}`" class="diff-line">
                    {{ describeDiff(diff) }}
                  </div>
                </div>

                <div class="doc-actions">
                  <button class="btn small primary" :data-testid="`review-${doc.id}`" type="button" @click="onReview(doc.id)">
                    逐件复核
                  </button>
                  <button class="btn small" :data-testid="`review-pass-${doc.id}`" type="button" @click="onPass(doc.id)">
                    复核通过 / 登为已确认
                  </button>
                </div>
              </article>
              <p v-if="!docsOf(todo.id, side.key).length" class="muted small-text">尚未领到{{ side.label }}资料</p>
            </div>
          </section>
        </div>

        <div class="pair-gate panel-inner">
          <div class="pair-row">
            <button class="btn" :data-testid="`pair-check-${todo.pairKey}`" type="button" @click="onPairCheck(todo)">
              核对路线与点位配套
            </button>
            <span
              v-if="pairInfo[todo.id]"
              class="pair-result"
              :class="pairInfo[todo.id].ok ? 'ok' : 'bad'"
              :data-testid="`pair-result-${todo.pairKey}`"
            >
              {{ pairInfo[todo.id].message }}
            </span>
          </div>

          <label class="explicit-check">
            <input
              :data-testid="`explicit-${todo.pairKey}`"
              type="checkbox"
              :disabled="todo.status === '已完成'"
              v-model="checkedMap[todo.id]"
            />
            <span>
              我已逐件核对路线与点位两份清单，确认配套无误、采用的是现行有效坐标，
              <strong>明确确认发出本次原复访</strong>（两份坐标各归各的清单，不拼接）。
            </span>
          </label>

          <div class="confirm-row">
            <button
              class="btn primary confirm-btn"
              :data-testid="`confirm-${todo.pairKey}`"
              type="button"
              :disabled="todo.status === '已完成'"
              @click="onConfirm(todo)"
            >
              {{ todo.status === '已完成' ? `复访已完成，回执 ${todo.receiptId ?? ''}` : '明确确认并发出原复访' }}
            </button>
            <button
              v-if="todo.status === '已完成'"
              class="btn"
              :data-testid="`open-receipt-${todo.pairKey}`"
              type="button"
              @click="openReceiptFor(todo.receiptId)"
            >
              打开此前的已办回执
            </button>
          </div>
        </div>
      </article>
    </div>

    <!-- ============================ 已办回执 ============================ -->
    <div v-else>
      <div class="panel receipt-search" data-testid="receipt-search-panel">
        <label class="search-field">
          <span>按领取的清单查回</span>
          <input
            v-model="receiptQuery.checklist"
            data-testid="receipt-search-checklist"
            placeholder="route.csv / location.csv / 第 2 版 / 出件编号 / 回执编号"
            type="text"
            @keyup.enter="runReceiptSearch"
          />
        </label>
        <label class="search-field">
          <span>按采用坐标查回</span>
          <input
            v-model="receiptQuery.coordinate"
            data-testid="receipt-search-coordinate"
            placeholder="如 R4 东侧更正后的坐标"
            type="text"
            @keyup.enter="runReceiptSearch"
          />
        </label>
        <button class="btn primary" data-testid="receipt-search-btn" type="button" @click="runReceiptSearch">
          查回回执
        </button>
        <button class="btn ghost" data-testid="receipt-search-reset" type="button" @click="resetReceiptSearch">
          重置条件
        </button>
      </div>

      <div class="receipt-list" data-testid="receipt-list">
        <div v-if="!receiptResults.length" class="panel empty-panel" data-testid="receipt-empty">
          没有符合条件的已办回执。点位经办实际确认完成一笔复访后，回执会出现在这里，并可按领取的清单与采用坐标查回。
        </div>

        <article
          v-for="receipt in receiptResults"
          :key="receipt.id"
          class="panel receipt-card"
          :data-testid="`receipt-card-${receipt.id}`"
        >
          <header class="receipt-head">
            <div>
              <h3>
                已办回执
                <code class="receipt-id" data-testid="receipt-id">{{ receipt.id }}</code>
              </h3>
              <p class="muted small-text">
                配对编号 {{ receipt.pairKey }} ｜ 经办人 {{ receipt.operator }} ｜ 确认完成时间 {{ formatTime(receipt.confirmedAt) }}
              </p>
            </div>
            <span class="status-badge status-已完成">已完成</span>
          </header>

          <p class="receipt-main-coordinate" :data-testid="`receipt-adopted-coordinate-${receipt.id}`">
            本次复访采用坐标（取自领取并核验通过的路线清单，单一来源、不拼接）：
            <strong>{{ receipt.adoptedCoordinate || '—' }}</strong>
          </p>

          <div class="receipt-refs">
            <div
              v-for="ref in [receipt.route, receipt.location]"
              :key="ref.module"
              class="receipt-ref"
              :data-testid="`receipt-ref-${receipt.id}-${ref.module}`"
            >
              <h4>
                {{ ref.module === 'route' ? '领取的路线清单' : '领取的点位清单' }}：{{ ref.filename }}
                <span class="tag">出件第 {{ ref.seq ?? '?' }} 版</span>
                <span class="tag">{{ sourceLabel(ref.source) }}</span>
              </h4>
              <p class="small-text">
                出件登记：<code>{{ ref.issuanceId ?? '—' }}</code> ｜ 领取时间：{{ formatTime(ref.receivedAt) }} ｜
                清单编号：{{ ref.codes.join('、') || '—' }}
              </p>
              <p class="adopted-line" :data-testid="`receipt-adopted-${receipt.id}-${ref.module}`">
                该清单采用坐标：<strong>{{ ref.adoptedCoordinate || '—' }}</strong>
              </p>
              <details class="receipt-rows">
                <summary>查看领取清单的业务行与字段（独立导出，只含本页自己的行）</summary>
                <div class="table-scroll">
                  <table v-if="ref.rows.length" class="data-table compact-table">
                    <thead>
                      <tr>
                        <th v-for="column in receiptRowColumns(ref)" :key="column">{{ column }}</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="(row, rowIndex) in ref.rows" :key="rowIndex">
                        <td v-for="column in receiptRowColumns(ref)" :key="column">{{ row[column] ?? '—' }}</td>
                      </tr>
                    </tbody>
                  </table>
                  <p v-else class="muted small-text">无业务行</p>
                </div>
              </details>
            </div>
          </div>
        </article>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { useRoute } from 'vue-router'

import {
  confirmDocumentReview,
  confirmRevisit,
  getRevisitData,
  pullForTodo,
  receiveChecklistContent,
  resetRevisit,
  searchReceipts,
  submitDocumentReview,
  verifyTodoPairing,
  verdictLabel,
  type PairingResult,
} from '@/api/revisit-service'
import { REVISIT_STORAGE_KEY, type ReceivedDocument, type RevisitReceipt, type RevisitSnapshot, type RevisitTodo } from '@/data/revisit-store'
import { coordinateCellsOfRow, describeDiff } from '@/domain/revisit/contract'
import type { RevisitModuleKey } from '@/domain/revisit/contract'

const route = useRoute()
const sides: { key: RevisitModuleKey; label: string }[] = [
  { key: 'route', label: '路线记录' },
  { key: 'location', label: '采样点位' },
]

const snapshot = ref<RevisitSnapshot>({
  schemaVersion: 1,
  issuances: [],
  todos: [],
  documents: [],
  receipts: [],
  seq: {},
  counters: { issuance: 0, document: 0, receipt: 0 },
})
const tab = ref<'todo' | 'receipts'>('todo')
const flash = ref<{ kind: 'ok' | 'err'; text: string } | null>(null)
const checkedMap = reactive<Record<string, boolean>>({})
const pairInfo = reactive<Record<string, PairingResult>>({})
const receiptQuery = reactive({ checklist: '', coordinate: '' })
const receiptResults = ref<RevisitReceipt[]>([])
let flashTimer: ReturnType<typeof setTimeout> | undefined

const sortedTodos = computed<RevisitTodo[]>(() =>
  [...snapshot.value.todos].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)),
)

const reviewedCount = computed(
  () => snapshot.value.documents.filter((doc) => doc.review !== null).length,
)
const blockedCount = computed(
  () =>
    snapshot.value.documents.filter((doc) => {
      const verdict = doc.review?.verdict
      return verdict === 'tampered' || verdict === 'superseded' || verdict === 'empty' || verdict === 'unregistered' || verdict === 'header-mismatch'
    }).length,
)

function showFlash(kind: 'ok' | 'err', text: string): void {
  flash.value = { kind, text }
  if (flashTimer) clearTimeout(flashTimer)
  flashTimer = setTimeout(() => {
    flash.value = null
  }, 8000)
}

function reload(): void {
  snapshot.value = getRevisitData()
  receiptResults.value = searchReceipts({ ...receiptQuery })
}

function onStorage(event: StorageEvent): void {
  if (event.key === REVISIT_STORAGE_KEY) reload()
}

onMounted(() => {
  reload()
  window.addEventListener('storage', onStorage)
  if (route.query.tab === 'receipts') {
    tab.value = 'receipts'
  }
})

onUnmounted(() => {
  window.removeEventListener('storage', onStorage)
  if (flashTimer) clearTimeout(flashTimer)
})

function docsOf(todoId: string, module: RevisitModuleKey): ReceivedDocument[] {
  return snapshot.value.documents
    .filter((doc) => doc.todoId === todoId && doc.module === module)
    .sort((a, b) => (a.receivedAt < b.receivedAt ? 1 : -1))
}

function formatTime(iso: string): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

function shortDigest(digest: string): string {
  return digest ? digest.slice(0, 8) : '—'
}

function sourceLabel(source: string): string {
  if (source === 'issued-pull') return '领取出件'
  if (source === 'download-return') return '下载回传'
  return '文件导入'
}

function coordinatePreview(todo: RevisitTodo, module: RevisitModuleKey): string {
  const head = todo[module]
  if (!head) return ''
  const issuance = snapshot.value.issuances.find((item) => item.id === head.issuanceId)
  if (!issuance) return ''
  const matchedRows = issuance.entries.filter((row) =>
    issuance.pairKeys.some((token) => {
      const codeField = module === 'route' ? '路线编号' : '点位编号'
      return String(row[codeField] ?? '').toUpperCase().includes(token.toUpperCase())
    }),
  )
  const rows = matchedRows.length ? matchedRows : issuance.entries
  return rows
    .flatMap((row) => coordinateCellsOfRow(module, row))
    .map((cell) => `${cell.field}=${cell.value}`)
    .join('；')
}

async function readFileInput(event: Event): Promise<File | null> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0] ?? null
  return file
}

/**
 * 读取领到的 CSV 原文：用 ignoreBOM 保留开头的 U+FEFF，
 * 让「已领资料」留存与下载件一致的原文；解析/指纹侧会自行 stripBom。
 */
async function readCsvFile(file: File): Promise<string> {
  const buffer = await file.arrayBuffer()
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(buffer)
}

function resetInput(event: Event): void {
  const input = event.target as HTMLInputElement
  input.value = ''
}

async function onGlobalFile(event: Event, module: RevisitModuleKey): Promise<void> {
  const file = await readFileInput(event)
  if (!file) return
  try {
    const content = await readCsvFile(file)
    const result = receiveChecklistContent({ module, content, filename: file.name, source: 'upload' })
    showFlash(result.ok ? 'ok' : 'err', result.message)
    if (result.ok) tab.value = 'todo'
    reload()
  } catch {
    showFlash('err', '读取导入文件失败，请确认是 CSV 文本文件')
  } finally {
    resetInput(event)
  }
}

async function onCardFile(event: Event, todoId: string, module: RevisitModuleKey): Promise<void> {
  const file = await readFileInput(event)
  if (!file) return
  try {
    const content = await readCsvFile(file)
    const result = receiveChecklistContent({ module, content, filename: file.name, source: 'upload', todoId })
    showFlash(result.ok ? 'ok' : 'err', result.message)
    reload()
  } catch {
    showFlash('err', '读取导入文件失败，请确认是 CSV 文本文件')
  } finally {
    resetInput(event)
  }
}

function pullLatest(module: RevisitModuleKey): void {
  const heads = sortedTodos.value
    .filter((todo) => todo[module] !== null)
    .sort((a, b) => (b[module]!.seq - a[module]!.seq))
  const todo = heads[0]
  if (!todo) {
    showFlash('err', `${module === 'route' ? '路线记录' : '采样点位'}页还没有复访清单出件`)
    return
  }
  const result = pullForTodo(todo.id, module)
  showFlash(result.ok ? 'ok' : 'err', result.message)
  reload()
}

function onPull(todo: RevisitTodo, module: RevisitModuleKey): void {
  const result = pullForTodo(todo.id, module)
  showFlash(result.ok ? 'ok' : 'err', result.message)
  reload()
}

function onReview(documentId: string): void {
  const result = submitDocumentReview(documentId)
  showFlash(result.ok ? 'ok' : 'err', result.message)
  reload()
}

function onPass(documentId: string): void {
  const result = confirmDocumentReview(documentId)
  showFlash(result.ok ? 'ok' : 'err', result.message)
  reload()
}

function onPairCheck(todo: RevisitTodo): void {
  pairInfo[todo.id] = verifyTodoPairing(todo.id)
}

function onConfirm(todo: RevisitTodo): void {
  const result = confirmRevisit({ todoId: todo.id, explicit: Boolean(checkedMap[todo.id]) })
  showFlash(result.ok ? 'ok' : 'err', result.message)
  if (result.ok) {
    checkedMap[todo.id] = false
    receiptQuery.checklist = ''
    receiptQuery.coordinate = ''
    tab.value = 'receipts'
  }
  reload()
}

function openReceipts(): void {
  tab.value = 'receipts'
  runReceiptSearch()
}

function openReceiptFor(receiptId: string | null): void {
  tab.value = 'receipts'
  receiptQuery.checklist = receiptId ?? ''
  receiptQuery.coordinate = ''
  runReceiptSearch()
}

function runReceiptSearch(): void {
  receiptResults.value = searchReceipts({ checklist: receiptQuery.checklist, coordinate: receiptQuery.coordinate })
}

function resetReceiptSearch(): void {
  receiptQuery.checklist = ''
  receiptQuery.coordinate = ''
  runReceiptSearch()
}

function onReset(): void {
  resetRevisit()
  checkedMap && Object.keys(checkedMap).forEach((key) => delete checkedMap[key])
  Object.keys(pairInfo).forEach((key) => delete pairInfo[key])
  showFlash('ok', '已清空全部复访待办、复核记录与已办回执（业务记录不受影响）')
  reload()
}

function receiptRowColumns(ref: { rows: Record<string, string>[] }): string[] {
  return ref.rows.length ? Object.keys(ref.rows[0]) : []
}
</script>
