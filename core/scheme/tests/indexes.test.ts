import { describe, expect, expectTypeOf, it } from 'vitest'
import {
  DataScheme,
  DiscriminatedModel,
  Discriminator,
  Identifier,
  Model,
  Prop,
  ReferenceSet,
  ReferenceTo,
  ScalarField,
  defineCollection,
  defineDiscriminatedCollection,
  isScalarField
} from '../lib'

@Model({ name: 'Note' })
class Note {
  @Identifier({ type: 'number' })
  id: number

  @ReferenceTo(() => Note, { onRefDeleting: 'set-null' })
  parentId: Note['id'] | null

  @Prop({ type: 'boolean' })
  pinned: boolean

  @Prop({ type: 'literal', values: ['draft', 'published'] })
  status: 'draft' | 'published'

  @ReferenceSet(() => Note)
  related: Note['id'][]

  @Prop({ type: 'json' })
  metadata: { color: string }
}

@DiscriminatedModel({ name: 'Entry', discriminatorKey: 'kind' })
class Entry {
  @Identifier({ type: 'number' })
  id: number

  @Prop({ type: 'literal', values: ['draft', 'published'] })
  kind: 'draft' | 'published'
}

@Discriminator('published')
class Published extends Entry {
  declare kind: 'published'

  @Prop({ type: 'string' })
  url: string
}

@Discriminator('draft')
class Draft extends Entry {
  declare kind: 'draft'
}

const entryOptions = {
  baseScheme: Entry,
  discriminators: [Published, Draft],
  identifier: 'id',
  discriminatorKey: 'kind'
} as const

describe('Составные индексы', () => {
  it('сохраняет порядок полей и несколько индексов, прежнее объявление остаётся без индексов', () => {
    const indexes = [
      ['parentId', 'status', 'id'],
      ['status', 'pinned']
    ] as const
    const scheme = new DataScheme({
      note: defineCollection(Note, 'id', { indexes }),
      entry: defineDiscriminatedCollection({ ...entryOptions, indexes: [['kind', 'id']] })
    })

    expect(scheme.collectionsScheme.note.indexes).toEqual(indexes)
    expect(scheme.collectionsScheme.entry.indexes).toEqual([['kind', 'id']])
    expect(defineCollection(Note, 'id').indexes).toBeUndefined()
    expectTypeOf(scheme.collectionsScheme.note.identifierType).toEqualTypeOf<number>()
    expectTypeOf(scheme.collectionsScheme.entry.model).instance.toEqualTypeOf<Published | Draft>()
  })

  it('разрешает общие скалярные поля и одиночную ссылку', () => {
    const scheme = new DataScheme({ note: defineCollection(Note, 'id') })
    const fields = ['id', 'parentId', 'pinned', 'status', 'related', 'metadata', 'unknown']
    const scalar = fields.filter((field) => isScalarField(scheme.models.Note.scheme, field))

    expect(scalar).toEqual(['id', 'parentId', 'pinned', 'status'])
    expectTypeOf<ScalarField<Note>>().toEqualTypeOf<'id' | 'parentId' | 'pinned' | 'status'>()
    expectTypeOf<ScalarField<Published | Draft>>().toEqualTypeOf<'id' | 'kind'>()
  })

  it('отклоняет одиночный ключ, неизвестное поле, массив и поле отдельного варианта', () => {
    // @ts-expect-error для одного поля есть index у декоратора
    expect(() => defineCollection(Note, 'id', { indexes: [['status']] })).toThrow(/distinct fields/)
    // @ts-expect-error такого поля нет
    expect(() => defineCollection(Note, 'id', { indexes: [['other', 'id']] })).toThrow(/Note.other/)
    // @ts-expect-error множество ссылок
    expect(() => defineCollection(Note, 'id', { indexes: [['id', 'related']] })).toThrow(/Note.related/)
    const invalidEntry = () =>
      defineDiscriminatedCollection({
        ...entryOptions,
        // @ts-expect-error url — только у Published
        indexes: [['kind', 'url']]
      })

    expect(invalidEntry).toThrow(/Entry.url/)
  })

  it('отклоняет повтор поля и одинаковые индексы', () => {
    expect(() => defineCollection(Note, 'id', { indexes: [['status', 'status']] })).toThrow(
      /distinct fields/
    )
    const index = ['parentId', 'id'] as const

    expect(() => defineCollection(Note, 'id', { indexes: [index, index] })).toThrow(/Duplicate index/)
  })
})
