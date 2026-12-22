import { IType } from '@oxeo/scheme'
import { CollectionDriverParams, RelationRecord, TableRelationSlice } from '../types/driver.types'

export interface DriverQueries {
  // models
  'collections.create': CollectionDriverParams.Create
  'collections.remove': CollectionDriverParams.Record
  'collections.update': CollectionDriverParams.Update
  'collections.replace': CollectionDriverParams.Replace
  // table
  'table.removeRecordsByModel': TableRelationSlice
  'table.removeRecord': RelationRecord
  'table.createRecord': RelationRecord
}

/** Исходная запись нужна только слушателям. Драйвер получает отдельно params. */
export type DriverQueryMap = {
  [K in keyof DriverQueries]: { action: K; params: DriverQueries[K]; before?: object }
}
export type DriverQuery = DriverQueryMap[keyof DriverQueries]

export const createQueryBuilder = () => {
  const queriesStore: DriverQuery[] = []
  const updates: { [model: string]: Map<IType, DriverQueryMap['collections.update']> } = {}

  const append = (query: DriverQuery) => {
    if (query.action !== 'collections.update') {
      queriesStore.push(query)
      return
    }

    const { model, id, patches } = query.params
    updates[model] ??= new Map()
    const previous = updates[model].get(id)

    if (previous) {
      previous.params.patches.push(...patches)
      previous.before ??= query.before
      return
    }

    updates[model].set(id, query)
  }

  const getStore = (): DriverQuery[] => {
    const items = [...queriesStore]

    for (const byId of Object.values(updates)) {
      for (const query of byId.values()) {
        items.push(query)
      }
    }

    return items
  }

  return {
    put<T extends keyof DriverQueries>(action: T, params: DriverQueries[T], before?: object) {
      append({ action, params, before } as DriverQuery)
    },
    build: (options: { optimize?: boolean } = {}): DriverQuery[] => {
      if (options.optimize) {
        const removeModels = queriesStore.filter(
          (item): item is DriverQueryMap['collections.remove'] => {
            return item.action === 'collections.remove'
          }
        )

        // нет смысла вносить изменения в модель, которая удалится
        return getStore().filter(({ action, params }) => {
          const isModelAlreadyRemoving = removeModels.find(({ params: { model, id } }) => {
            return action === 'collections.update' && params.model === model && params.id === id
          })

          return !isModelAlreadyRemoving
        })
      }

      return getStore()
    },
    merge: (queries: DriverQuery[]) => {
      queries.forEach(append)
    }
  }
}
