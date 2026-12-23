import { expect, test } from '@jest/globals'
import {
  DataScheme,
  DiscriminatedModel,
  Discriminator,
  Identifier,
  Model,
  Prop,
  ReferenceSet,
  defineCollection,
  defineDiscriminatedCollection
} from '@oxeo/scheme'
import { createConnection } from 'mongoose'
import { MongoCollectionDriver } from '../../lib/drivers/collection.driver'
import { getMongoConnectionOptions, getMongoConnectionURL } from '../app/db'

@Model({ name: 'IndexedNote' })
class IndexedNote {
  @Identifier({ type: 'number' })
  id: number

  @Prop({ type: 'number', index: true })
  authorId: number

  @Prop({ type: 'boolean' })
  pinned: boolean

  @ReferenceSet(() => IndexedEntry, { index: true })
  entryIds: number[]

  @ReferenceSet(() => IndexedEntry)
  otherIds: number[]
}

@DiscriminatedModel({ name: 'IndexedEntry', discriminatorKey: 'kind' })
class IndexedEntry {
  @Identifier({ type: 'number' })
  id: number

  @Prop({ type: 'literal', values: ['draft', 'published'] })
  kind: 'draft' | 'published'
}

@Discriminator('draft')
class Draft extends IndexedEntry {
  declare kind: 'draft'
}

test('Mongo создаёт составные индексы в заданном порядке вместе с одиночными', async () => {
  const scheme = new DataScheme({
    note: defineCollection(IndexedNote, 'id', {
      indexes: [
        ['authorId', 'pinned', 'id'],
        ['pinned', 'id']
      ]
    }),
    entry: defineDiscriminatedCollection({
      baseScheme: IndexedEntry,
      discriminators: [Draft],
      identifier: 'id',
      discriminatorKey: 'kind',
      indexes: [['kind', 'id']]
    })
  })

  const connection = createConnection(getMongoConnectionURL(), getMongoConnectionOptions())

  try {
    await connection.asPromise()
    new MongoCollectionDriver(scheme, { connection })
    const note = connection.model('IndexedNote')
    const entry = connection.model('IndexedEntry')

    await Promise.all([note.init(), entry.init()])

    const noteIndexes = await note.listIndexes()
    const entryIndexes = await entry.listIndexes()

    expect(noteIndexes).toContainEqual(expect.objectContaining({ name: 'id_1', unique: true }))
    expect(noteIndexes).toContainEqual(expect.objectContaining({ name: 'authorId_1' }))
    expect(noteIndexes).toContainEqual(expect.objectContaining({ name: 'entryIds_1' }))
    expect(noteIndexes).not.toContainEqual(expect.objectContaining({ name: 'otherIds_1' }))
    expect(noteIndexes).toContainEqual(expect.objectContaining({ name: 'authorId_1_pinned_1_id_1' }))
    expect(noteIndexes).toContainEqual(expect.objectContaining({ name: 'pinned_1_id_1' }))
    expect(entryIndexes).toContainEqual(expect.objectContaining({ name: 'kind_1_id_1' }))
  } finally {
    await connection.close()
  }
})
