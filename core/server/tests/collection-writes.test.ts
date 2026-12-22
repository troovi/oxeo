import { createMemoryDriver } from '@oxeo-drivers/memory'
import { createMockKit, dataScheme, mock } from '@oxeo/devkit'
import { describe, expect, it, vi } from 'vitest'
import { CollectionWrite, DataSource } from '../lib/core'

const setup = () => {
  const source = new DataSource(dataScheme, { createDriver: createMemoryDriver })
  const writes: CollectionWrite[] = []

  source.subscribeWrites((write) => writes.push(structuredClone(write)))

  return { source, writes, kit: createMockKit(source) }
}

describe('DataSource.subscribeWrites', () => {
  it('сообщает исходную запись перед правкой, сменой варианта и удалением', async () => {
    const { source, writes, kit } = setup()
    const get = vi.spyOn(source.driver, 'get')
    const update = vi.spyOn(source.driver, 'update')

    await kit.addOfficeWorker({ workerId: 1 })
    await source.collections.worker.update(1, (draft) => {
      draft.name = 'Иван'
      draft.about.height = 180
    })
    await source.collections.worker.changeDiscriminator(1, 'revisor', {
      password: '',
      revisor_role: 'senior',
      job_type: 'self_employed',
      seats: []
    })
    await source.collections.worker.remove(1)

    const worker = { model: 'Worker', id: 1 }

    expect(writes).toStrictEqual([
      { ...worker, before: null },
      { ...worker, before: mock.Office({ workerId: 1 }) },
      { ...worker, before: mock.Office({ workerId: 1, name: 'Иван', about: { height: 180 } }) },
      { ...worker, before: expect.objectContaining({ type: 'revisor', name: 'Иван' }) }
    ])
    expect(get).toHaveBeenCalledTimes(3)
    expect(update).toHaveBeenCalledExactlyOnceWith({
      ...worker,
      patches: [
        { type: 'set', address: 'name', value: 'Иван' },
        { type: 'set', address: 'about.height', value: 180 }
      ]
    })
  })

  it('при добавлении дочерней записи знает родителя, при удалении — только изменённое поле', async () => {
    const { source, writes, kit } = setup()
    const get = vi.spyOn(source.driver, 'get')

    await kit.addDictionary({ dictionary: 'regions' })
    await kit.addOption({ dictionary: 'regions', value: 'a' })
    await source.collections.options.remove('a')

    const dictionary = { model: 'Dictionary', id: 'regions' }
    const option = { model: 'Option', id: 'a' }

    expect(writes).toStrictEqual([
      { ...dictionary, before: null },
      { ...option, before: null },
      { ...dictionary, before: mock.Dictionary({ dictionary: 'regions' }) },
      { ...option, before: mock.Option({ dictionary: 'regions', value: 'a' }) },
      { ...dictionary, fields: ['options'] }
    ])
    expect(get.mock.calls).toStrictEqual([[dictionary], [option]])
  })

  it('сохраняет исходные записи при каскаде и объединяет правки вложенных ссылок без чтения потребителя', async () => {
    const { source, writes, kit } = setup()

    await kit.addDictionary({ dictionary: 'regions' })
    await kit.addOption({ dictionary: 'regions', value: 'a' })
    await kit.addOption({ dictionary: 'regions', value: 'b' })
    await kit.addOfficeWorker({
      workerId: 1,
      about: { regions: ['a', 'b'] },
      contacts: { film: { actors: ['a'] } }
    })

    const get = vi.spyOn(source.driver, 'get')
    writes.length = 0
    await source.collections.dictionaries.remove('regions')

    expect(writes).toStrictEqual([
      {
        model: 'Dictionary',
        id: 'regions',
        before: mock.Dictionary({ dictionary: 'regions', options: ['a', 'b'] })
      },
      { model: 'Option', id: 'a', before: mock.Option({ dictionary: 'regions', value: 'a' }) },
      { model: 'Option', id: 'b', before: mock.Option({ dictionary: 'regions', value: 'b' }) },
      { model: 'Worker', id: 1, fields: expect.arrayContaining(['contacts', 'about']) }
    ])
    expect(writes[3].fields).toHaveLength(2)
    expect(get).toHaveBeenCalledTimes(3)
  })

  it('не сообщает об изменениях до проверки связей и при пустой правке', async () => {
    const { source, writes, kit } = setup()

    await expect(kit.addOption({ value: 'a', dictionary: 'regions' })).rejects.toThrow()
    await kit.addDictionary({ dictionary: 'regions' })
    await source.collections.dictionaries.update('regions', () => {})

    expect(writes).toStrictEqual([{ model: 'Dictionary', id: 'regions', before: null }])
  })
})
