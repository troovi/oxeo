import { DomainError, windowOf } from '@oxeo/scheme'
import type { DomainEvent, FindOptions, IType, RecordVersion, Where } from '@oxeo/scheme'
import type { ViewChange } from './view-reads'

/** Правило видимости записи. Зритель — проверенная сервером идентичность запроса или подключения. */
interface RowRule<Identity, Row> {
  read: (identity: Identity, record: Row) => boolean
  /** Можно требовать узкий фильтр у выборок. Чтение по id и захват ссылок всегда проверяет read. */
  select?: (identity: Identity, where: Where<Row>) => boolean
}

type RowOf<C> = C extends { get(id: never): Promise<infer R> } ? NonNullable<R> : never

/** Без правила коллекция открыта. false закрывает её целиком, включая представления. */
export interface RuntimeVisibility<C, Identity> {
  collections: { [K in keyof C]?: false | RowRule<Identity, RowOf<C[K]>> }
  /** Домены, чьи вызовы скрыты даже при отсутствии изменений (например, идемпотентный повтор). */
  privateDomains?: readonly string[]
}

/** Событие для конкретного подключения. Вызывается транспортом только для событий с ограничениями. */
export type EventFor<Identity> = (identity: Identity) => DomainEvent

export interface ReadableCollection {
  get(id: IType): Promise<object | null>
  findBy(filter: object, opts?: FindOptions): Promise<object[]>
  count(filter: object): Promise<number>
}

/** Одна проверка для запросов, захвата ссылок, представлений и потока событий. */
export class Visibility<Identity> {
  private readonly rules = new Map<string, RowRule<Identity, object> | false>()
  private readonly privateDomains: Set<string>

  constructor(policy: RuntimeVisibility<object, Identity>, collections: object) {
    for (const [name, rule] of Object.entries(policy.collections)) {
      if (
        !Object.prototype.hasOwnProperty.call(collections, name) ||
        (rule !== false && typeof rule?.read !== 'function')
      ) {
        throw new Error(`Invalid visibility rule for ${name}`)
      }

      this.rules.set(name, rule)
    }

    this.privateDomains = new Set(policy.privateDomains)
  }

  restricted(name: string) {
    return this.rules.has(name)
  }

  /** Сначала отбираем видимые записи, только потом берём первые limit и считаем размер выборки. */
  collection(name: string, source: ReadableCollection, idKey: string, identity: Identity | null) {
    const rule = this.rules.get(name)

    if (rule === undefined) {
      return source
    }

    const allowed = (record: object) => identity !== null && rule && rule.read(identity, record)
    const findBy = async (where: object, opts?: FindOptions) => {
      if (identity === null || !rule) {
        return []
      }

      if (rule.select && !rule.select(identity, where)) {
        throw new DomainError('forbidden', `Selection not allowed for ${name}`)
      }

      const rows = (await source.findBy(where)).filter(allowed)

      if (!opts?.order && opts?.limit === undefined) {
        return rows
      }

      const entries = rows.map((row): [IType, object] => [Reflect.get(row, idKey), row])

      return windowOf(entries, opts).map(([, row]) => row)
    }

    const get = async (id: IType) => {
      if (identity === null || !rule) {
        return null
      }

      const row = await source.get(id)

      return row && allowed(row) ? row : null
    }

    return {
      get,
      findBy,
      getAll: () => findBy({}),
      findOneBy: async (where: object) => (await findBy(where))[0] ?? null,
      exists: async (id: IType) => (await get(id)) !== null,
      existsBy: async (where: object) => (await findBy(where)).length > 0,
      count: async (where: object = {}) => (await findBy(where)).length
    }
  }

  /** Пакет по списку идентификаторов уже ограничен запрошенными id. */
  filter(name: string, identity: Identity | null, records: object[]) {
    const rule = this.rules.get(name)

    if (rule === undefined) {
      return records
    }

    return identity === null || !rule ? [] : records.filter((record) => rule.read(identity, record))
  }

  /**
   * Публичная версия безопасна даже для транспорта без адресной рассылки. Если зрителю видна лишь часть
   * изменений, он получает только её, без аргументов, результата и автора вызова. Утрата доступа удаляет
   * запись из реплики прежнего зрителя. Пропускать ревизию нельзя даже при пустом результате.
   */
  project(event: DomainEvent, versions: ViewChange[]) {
    const privateCall = this.privateDomains.has(event.domain)
    const protectedRows = versions.some(({ collection }) => this.restricted(collection))

    if (!privateCall && !protectedRows) {
      return null
    }

    return (identity: Identity | null): DomainEvent => {
      const changes: RecordVersion[] = []
      let complete = protectedRows

      for (const [index, version] of versions.entries()) {
        const { collection, id, record, writes } = version
        const rule = this.rules.get(collection)

        if (rule === undefined) {
          changes.push(event.changes[index])
          continue
        }

        const before = writes[0].before
        const wasVisible = identity !== null && rule && before && rule.read(identity, before)
        const visible = identity !== null && rule && record && rule.read(identity, record)

        if (visible) {
          changes.push(event.changes[index])
        } else if (wasVisible) {
          changes.push({ collection, id, record: null })
        }

        if (!visible || (before && !wasVisible)) {
          complete = false
        }
      }

      if (complete) {
        return event
      }

      return {
        epoch: event.epoch,
        revision: event.revision,
        domain: '',
        method: '',
        params: null,
        ctx: { actor: null, at: 0, today: '' },
        result: null,
        changes,
        invalidatedViews: event.invalidatedViews
      }
    }
  }
}
