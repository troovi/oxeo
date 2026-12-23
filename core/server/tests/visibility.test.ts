import { describe, expect, it } from 'vitest'
import type { Query } from '@oxeo/scheme'
import { createRuntime } from './runtime.fixture'

const privateNotes = async () => {
  const world = createRuntime({
    collections: {
      note: { read: (name, note) => name === String(note.authorId) },
      author: false
    },
    privateDomains: ['notes']
  })

  for (const name of ['1', '2']) {
    await world.runtime.run({ domain: 'notes', method: 'addAuthor', params: { name } }, name)
    await world.runtime.run(
      {
        domain: 'notes',
        method: 'add',
        params: { text: 'Текст ' + name, authorId: Number(name) }
      },
      name
    )
  }

  return world
}

describe('видимость записей', () => {
  it('фильтрует до limit, защищает подсчёт, get, захват ссылок и чтения сервиса представления', async () => {
    const { runtime } = await privateNotes()
    const queries: Query[] = [
      { kind: 'find', collection: 'note', where: null, limit: 1 },
      { kind: 'get', collection: 'note', ids: [1, 2] },
      { kind: 'count', collection: 'note', where: null },
      { kind: 'get', collection: 'author', ids: [2] },
      { kind: 'view', view: 'notes', method: 'summary', params: { authorId: 1 } },
      { kind: 'view', view: 'notes', method: 'byStatus', params: { authorId: 1 } }
    ]
    const answer = await runtime.query({ queries }, '2')

    expect(answer.results).toMatchObject([
      { ids: [2] },
      { ids: [2] },
      { count: 1 },
      { ids: [] },
      { value: { author: null, drafts: 0 } },
      { error: { code: 'forbidden' } }
    ])
    expect(answer.records).toMatchObject([{ collection: 'note', id: 2 }])
    const anonymous = await runtime.query({ queries })

    expect(anonymous.records).toEqual([])
    expect(anonymous.results[2]).toEqual({ count: 0 })
    const author = await runtime.query({ queries }, '1')

    expect(author.results[4]).toMatchObject({ value: { drafts: 1 } })
  })

  it('скрывает параметры, результат, актора и удаления, сохраняя порядок потока', async () => {
    const { runtime, events, projections } = await privateNotes()
    await runtime.run({ domain: 'notes', method: 'remove', params: { noteId: 2 } }, '2')
    await runtime.run({ domain: 'notes', method: 'whoami', params: {} }, '2')

    expect(events.map((event) => event.revision)).toEqual([1, 2, 3, 4, 5, 6])
    for (const [index, event] of events.entries()) {
      expect(event).toMatchObject({
        domain: '',
        method: '',
        changes: [],
        result: null,
        params: null,
        ctx: { actor: null }
      })
      expect(projections[index]?.('3')).toEqual(event)
    }

    expect(projections[3]?.('2')).toMatchObject({
      method: 'add',
      result: 2,
      changes: [{ id: 2, record: { text: 'Текст 2' } }]
    })
    expect(projections[4]?.('2').changes).toEqual([{ collection: 'note', id: 2, record: null }])
    expect(projections[5]?.('2')).toEqual(events[5])
  })

  it('при потере доступа реплика получает удаление, а автор вызова не получает закрытую запись', async () => {
    const { runtime, projections, events } = createRuntime({
      collections: { note: { read: (_, note) => note.status === 'draft' } }
    })
    await runtime.run({ domain: 'notes', method: 'addAuthor', params: { name: 'Анна' } }, '1')
    await runtime.run({ domain: 'notes', method: 'add', params: { text: 'Скрыть', authorId: 1 } }, '1')
    const answer = await runtime.run({ domain: 'notes', method: 'publish', params: { noteId: 1 } }, '1')

    expect(projections[0]).toBeUndefined()
    expect(events[0].method).toBe('addAuthor')
    expect(answer.changes).toEqual([{ collection: 'note', id: 1, record: null }])
    expect(projections[2]?.('1').changes).toEqual(answer.changes)
  })

  it('ограничивает широкие выборки, проверяет записи и при точном фильтре', async () => {
    const { runtime, serverSource } = createRuntime({
      collections: {
        author: {
          select: (_, where) => typeof where.name === 'string',
          read: (name, author) => author.name === name
        }
      }
    })
    await serverSource.collections.author.create({ authorId: 1, name: 'Анна' })
    const { results } = await runtime.query(
      {
        queries: [
          { kind: 'find', collection: 'author', where: {} },
          { kind: 'count', collection: 'author', where: null },
          { kind: 'find', collection: 'author', where: { name: 'Анна' } },
          { kind: 'get', collection: 'author', ids: [1] }
        ]
      },
      'Олег'
    )

    expect(results).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ code: 'forbidden' }) }),
      expect.objectContaining({ error: expect.objectContaining({ code: 'forbidden' }) }),
      { ids: [] },
      { ids: [] }
    ])
  })
})
