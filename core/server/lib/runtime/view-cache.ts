import type { QueryResults } from '@oxeo/scheme'
import { ViewChange, ViewReads } from './view-reads'

interface CachedView {
  viewId: number
  reads: ViewReads
  result: Promise<QueryResults.Value>
}

/** Номер принадлежит одному расчёту в пределах эпохи. Один и тот же запрос после сброса получит новый номер. */
export class ViewCache {
  private readonly entries = new Map<string, CachedView>()
  private lastId = 0
  private day: string | null = null
  private resetPending = false

  /** Параллельные читатели делят расчёт. Событие может сбросить его ещё до отправки ответа. */
  resolve(key: string, today: string, compute: (reads: ViewReads) => Promise<unknown>) {
    this.useDay(today)
    const cached = this.entries.get(key)

    if (cached) {
      return cached.result
    }

    const reads = new ViewReads()
    const viewId = ++this.lastId
    const result = this.calculate(reads, viewId, compute)

    this.entries.set(key, { viewId, reads, result })
    result.catch(() => {
      if (this.entries.get(key)?.viewId === viewId) {
        this.entries.delete(key)
      }
    })

    return result
  }

  invalidate(changes: ViewChange[], today: string) {
    this.useDay(today)
    const ids: number[] = []

    if (!changes.length && !this.resetPending) {
      return ids
    }

    for (const [key, entry] of this.entries) {
      if (changes.some((change) => entry.reads.isAffected(change))) {
        this.entries.delete(key)
        ids.push(entry.viewId)
      }
    }

    if (this.resetPending) {
      this.resetPending = false
      return null
    }

    return ids
  }

  reset() {
    this.entries.clear()
    this.resetPending = true
  }

  private useDay(day: string) {
    if (this.day !== null && this.day !== day) {
      this.reset()
    }

    this.day = day
  }

  private async calculate(
    reads: ViewReads,
    viewId: number,
    compute: (reads: ViewReads) => Promise<unknown>
  ) {
    const value = structuredClone(await compute(reads))
    return { value, reads: reads.collections(), viewId }
  }
}
