import { describe, expect, it } from 'vitest'
import { ViewCache } from '../lib/runtime/view-cache'
import { ViewChange, ViewReads } from '../lib/runtime/view-reads'
import { createRuntime } from './runtime.fixture'

const first = { noteId: 1, authorId: 1, status: 'draft' }
const second = { ...first, authorId: 2 }

const change = (before: object | null, record: object | null): ViewChange => ({
  collection: 'note',
  id: 1,
  writes: [{ model: 'Note', id: 1, before }],
  record
})

describe('зависимости представлений', () => {
  it('два автора и два представления, текст не меняет группировку по статусам', async () => {
    const { runtime } = createRuntime()
    const queries = ['summary', 'byStatus'].flatMap((method) =>
      [1, 2].map((authorId) => ({ kind: 'view' as const, view: 'notes', method, params: { authorId } }))
    )
    const read = async () => {
      const { results } = await runtime.query({ queries })
      return results.map((result) => {
        if (!('viewId' in result)) {
          throw new Error('Нет номера значения')
        }

        return result.viewId
      })
    }

    for (const name of ['Аня', 'Борис']) {
      await runtime.run({ domain: 'notes', method: 'addAuthor', params: { name } }, null)
    }

    const empty = await read()
    const added = await runtime.run(
      { domain: 'notes', method: 'add', params: { text: 'текст', authorId: 1 } },
      null
    )

    expect(added.invalidatedViews).toEqual([empty[0], empty[2]])
    const next = await read()

    expect(next[1]).toBe(empty[1])
    expect(next[3]).toBe(empty[3])
    const renamed = await runtime.run(
      { domain: 'notes', method: 'rename', params: { noteId: 1, text: 'новый' } },
      'редактор'
    )

    expect(renamed.invalidatedViews).toEqual([next[0]])
    expect(JSON.stringify(renamed)).not.toContain('"before"')
    const removed = await runtime.run(
      { domain: 'notes', method: 'remove', params: { noteId: 1 } },
      null
    )

    expect(removed.invalidatedViews).toEqual([next[2]])
  })

  it('различает чтение записи и проверку её наличия, включая отсутствующий id', () => {
    const get = new ViewReads()
    const exists = new ViewReads()

    get.track('note', 'get', 1)
    exists.track('note', 'exists', 1)
    for (const reads of [get, exists]) {
      expect(reads.isAffected(change(null, first))).toBe(true)
      expect(reads.isAffected(change(first, null))).toBe(true)
      expect(reads.isAffected({ ...change(null, first), id: '1' })).toBe(false)
    }

    expect(get.isAffected(change(first, second))).toBe(true)
    expect(exists.isAffected(change(first, second))).toBe(false)
  })

  it.each(['findBy', 'findOneBy', 'count', 'existsBy', 'groupCount'])(
    '%s учитывает вход в выборку и выход из неё',
    (method) => {
      const reads = new ViewReads()
      const where = { authorId: { in: [1, 3] } }

      reads.track('note', method, method === 'groupCount' ? { where, by: ['status'] } : where)
      where.authorId.in.length = 0

      expect(reads.isAffected(change(first, second))).toBe(true)
      expect(reads.isAffected(change(second, first))).toBe(true)
      expect(reads.isAffected(change(second, null))).toBe(false)
      expect(reads.isAffected(change(first, { ...first, text: 'новый' }))).toBe(
        method.startsWith('find')
      )
      expect(reads.isAffected(change(first, { ...first, status: 'published' }))).toBe(
        !['count', 'existsBy'].includes(method)
      )
    }
  )

  it('не пропускает старую запись без поля, которое Mongo приравнивает к null', () => {
    const reads = new ViewReads()

    reads.track('note', 'count', { removedAt: null })

    expect(reads.isAffected(change(first, { ...first, removedAt: 1 }))).toBe(true)
    expect(reads.isAffected(change(first, null))).toBe(true)
  })

  it('при косвенной записи проверяет затронутые поля, при повторной учитывает и промежуточные версии', () => {
    const reads = new ViewReads()
    reads.track('note', 'groupCount', { by: ['status'], where: { authorId: 1 } })

    const update = (field: string) => ({ model: 'Note', id: 1, fields: [field] })
    const entry = change(second, second)

    expect(reads.isAffected({ ...entry, writes: [update('authorId')] })).toBe(true)
    expect(reads.isAffected({ ...entry, writes: [update('status')] })).toBe(false)
    expect(reads.isAffected({ ...entry, record: first, writes: [update('status')] })).toBe(true)
    expect(
      reads.isAffected({ ...entry, writes: [...entry.writes, ...change(first, second).writes] })
    ).toBe(true)
  })

  it('сбрасывает незаконченный расчёт и не возвращает его в кэш после ответа', async () => {
    const cache = new ViewCache()
    let finish!: (value: number) => void
    const pending = cache.resolve('all', 'today', async (reads) => {
      reads.track('note', 'getAll', undefined)
      return new Promise<number>((resolve) => {
        finish = resolve
      })
    })
    const compute = async () => 2

    expect(cache.resolve('all', 'today', compute)).toBe(pending)
    const ids = cache.invalidate([change(null, first)], 'today')
    const fresh = cache.resolve('all', 'today', compute)
    finish(1)

    expect(ids).toEqual([(await pending).viewId])
    expect(cache.resolve('all', 'today', compute)).toBe(fresh)
    expect((await fresh).value).toBe(2)
    expect(cache.invalidate([], 'tomorrow')).toBeNull()
    expect(cache.resolve('all', 'tomorrow', compute)).not.toBe(fresh)
  })
})
