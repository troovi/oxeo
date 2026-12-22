import { isFilterOperators, matches } from '@oxeo/scheme'
import type { IType } from '@oxeo/scheme'
import type { CollectionWrite } from '../core/data-processor'

interface Selection {
  where: object
  /** Для подсчёта важна принадлежность выборке и поля группировки. У чтения самих записей by нет. */
  by?: readonly string[]
}

interface CollectionReads {
  records: Set<IType>
  existence: Set<IType>
  selections: Selection[]
}

/** До и после записи. У косвенного изменения связи могут быть известны только изменённые поля. */
export interface ViewChange {
  collection: string
  id: IType
  writes: CollectionWrite[]
  record: object | null
}

/** У старых записей поле может отсутствовать. Mongo включает его в выборку по null, память — нет. */
const uncertain = (record: object, where: object): boolean => {
  for (const key in where) {
    const condition = Reflect.get(where, key)
    const value = Reflect.get(record, key)

    if (condition === undefined || (condition === null && value === undefined)) {
      return true
    }

    if (!condition || typeof condition !== 'object' || Array.isArray(condition)) {
      continue
    }

    if (isFilterOperators(condition)) {
      if ('in' in condition && !Array.isArray(condition.in)) {
        return true
      }

      if (value === undefined && (condition.ne === null || condition.in?.includes(null))) {
        return true
      }
    } else if (uncertain(value && typeof value === 'object' ? value : {}, condition)) {
      return true
    }
  }

  return false
}

const affectsSelection = ({ where, by }: Selection, { record, writes }: ViewChange) => {
  if (record && uncertain(record, where)) {
    return true
  }

  const included = record !== null && matches(record, where)

  if (included && !by) {
    return true
  }

  for (const { before, fields } of writes) {
    if (before === undefined) {
      // Изменение обратной связи. Если фильтр зависит от затронутых полей, прежнее совпадение неизвестно.
      if (!fields || fields.some((field) => field in where)) {
        return true
      }

      if (included && by?.some((field) => fields.includes(field))) {
        return true
      }

      continue
    }

    if (before && uncertain(before, where)) {
      return true
    }

    const wasIncluded = before !== null && matches(before, where)

    if (wasIncluded !== included) {
      return true
    }

    if (by && included && record && before) {
      for (const field of by) {
        if ((Reflect.get(before, field) ?? null) !== (Reflect.get(record, field) ?? null)) {
          return true
        }
      }
    }
  }

  return false
}

/** Условия чтений остаются на сервере. Запоминаем и отсутствующие id, и фильтры с пустой выдачей. */
export class ViewReads {
  private readonly reads = new Map<string, CollectionReads>()

  collections() {
    return [...this.reads.keys()]
  }

  track(name: string, method: string, argument: unknown) {
    const entry: CollectionReads = this.reads.get(name) ?? {
      records: new Set<IType>(),
      existence: new Set<IType>(),
      selections: []
    }

    this.reads.set(name, entry)

    if (method === 'get' || method === 'exists') {
      const ids = method === 'get' ? entry.records : entry.existence
      ids.add(argument as IType)
      return
    }

    if (method === 'groupCount') {
      const { by, where = {} } = argument as { by: string[]; where?: object }
      entry.selections.push({ by: [...by], where: structuredClone(where) })
      return
    }

    if (method === 'findBy' || method === 'findOneBy' || method === 'count' || method === 'existsBy') {
      const where = structuredClone((argument ?? {}) as object)
      const by = method === 'count' || method === 'existsBy' ? [] : undefined

      entry.selections.push({ where, by })
      return
    }

    entry.selections.push({ where: {} })
  }

  isAffected(change: ViewChange) {
    const { collection, id, writes, record } = change
    const entry = this.reads.get(collection)

    if (!entry) {
      return false
    }

    if (entry.records.has(id)) {
      return true
    }

    if (entry.existence.has(id)) {
      const created = writes.some(
        ({ before, fields }) => before === null || (before === undefined && !fields)
      )

      if (!record || created) {
        return true
      }
    }

    return entry.selections.some((selection) => affectsSelection(selection, change))
  }
}
