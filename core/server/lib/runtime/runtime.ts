/**
 * Рантайм доменов — серверная сторона. Вызовы выполняются строго по одному: актор и момент — в контексте, событие
 * получает ревизию, новые версии записей, которые тронула операция, и уходит всем клиентам. Пакеты запросов клиентов идут
 * мимо очереди вызовов; представления считаются по запросу и кэшируются до события, которое тронет прочитанные ими
 * записи или изменит выборку. Домены, представления и их сервисы собирает контейнер (`container.ts`), схемы параметров — `@Params` на
 * методах. Транспорт, авторизацию и часовой пояс задаёт приложение через опции; фреймворк (NestJS и т. п.) остаётся
 * снаружи.
 */
import { hash, QueueManager } from '@companix/utils-js'
import { Collections, DomainError, Ids, ParamsError, accessRefusal, paramsOf } from '@oxeo/scheme'
import { roleOf } from '@oxeo/scheme/di'
import type {
  CollectionScheme,
  DataScheme,
  DomainCall,
  DomainContextOf,
  DomainEvent,
  DomainRoutes,
  DomainsMap,
  IType,
  ParamsSchema,
  Queries,
  Query,
  QueryAnswer,
  QueryBatch,
  QueryError,
  QueryResult,
  RecordVersion,
  RegisteredRole,
  ViewContextOf,
  ViewsMap
} from '@oxeo/scheme'
import type { CollectionWrite } from '../core/data-processor'
import { getGuaranteedValueByAddress } from '../utils'
import { Container, InjectionError, Token } from './container'
import { CounterCollection, CounterKey, createIdSource } from './ids'
import { ViewCache } from './view-cache'
import { ViewChange, ViewReads } from './view-reads'
import { EventFor, ReadableCollection, RuntimeVisibility, Visibility } from './visibility'

// types

/** Экземпляр представлений глазами рантайма: методы вызываются по именам из запроса. */
interface ViewInstance {
  [method: string]: (params: unknown, ctx: ViewContextOf) => Promise<unknown>
}

/** Методы коллекции, которые меняют данные: представлению они недоступны. */
const WRITES = new Set(['create', 'update', 'remove', 'changeDiscriminator'])

/** Экземпляр домена глазами рантайма: методы вызываются по именам из запроса. */
interface DomainInstance {
  [method: string]: (params: unknown, ctx: DomainContextOf) => Promise<unknown>
}

/**
 * Источник данных рантайма — `DataSource` oxeo: коллекции для доменов и чтений рантайма, схема — для имён, id и связей,
 * слушатель записей — чтобы знать, что тронула операция.
 */
export interface RuntimeSource<C> {
  collections: C
  scheme: DataScheme<CollectionScheme>
  subscribeWrites(listener: (write: CollectionWrite) => void): unknown
}

/** Вызов упал после первой записи: часть изменений уже в базе — клиенты пересинхронизируются. */
export interface PartialWrite {
  call: DomainCall
  /** Записи, которые вызов успел тронуть (без счётчиков идентификаторов). */
  writes: number
  error: unknown
}

/** Отказ запроса пакета: сам запрос и ошибка, которую он бросил. */
export interface QueryFailure {
  query: Query
  error: unknown
}

/** Доступ к операциям: роли актора для `@Allow`, суперроль и подписи ролей в тексте отказа. */
export interface RuntimeAccess<Actor> {
  /** Роли актора; без опции `access` их нет — операции `@Allow` доступны только системе. */
  rolesOf: (actor: Actor) => RegisteredRole[]
  /**
   * Суперроль: актор с ней проходит любой `@Allow`, служебные операции `@System` ему закрыты. Индексу доступа её
   * передают той же (`createAccessIndex(domains, { superRole })`).
   */
  superRole?: RegisteredRole
  /** Подпись роли в отказе «Действие доступно только: …»; по умолчанию — сама роль. */
  labelOf?: (role: RegisteredRole) => string
}

export interface RuntimeOptions<
  T extends DomainsMap,
  C,
  Identity,
  Actor,
  V extends ViewsMap = ViewsMap
> {
  /**
   * Реестр доменов: рантайм собирает их контейнером и исполняет методы со схемой `@Params`; метод без схемы —
   * неизвестная операция.
   */
  domains: T
  /** Реестр представлений: чтения, которые сервер считает и отдаёт клиенту значением. */
  views?: V
  /**
   * Источник данных: его коллекции контейнер подставляет параметру типа `Collections`, по коллекции счётчиков собирает
   * выдачу `Ids`.
   */
  dataSource: RuntimeSource<C>
  /** Коллекция счётчиков числовых идентификаторов; её записи клиентам не уходят и частичной записью не считаются. */
  counterCollection: CounterKey<C>
  /**
   * Актор по идентичности из запроса (например, из JWT). Вызывается внутри очереди — права читаются уже после
   * предыдущих вызовов; бросает, если доступа нет. Идентичность `null` — система, актор `null`.
   */
  resolveActor: (identity: Identity) => Actor | Promise<Actor>
  /** Доступ к операциям `@Allow` и `@System`: рантайм проверяет его после актора, до тела метода. */
  access?: RuntimeAccess<Actor>
  /** Ограничения чтения и рассылки записей. Не меняют доступ доменов к коллекциям. */
  visibility?: RuntimeVisibility<C, Identity>
  /** Дата `YYYY-MM-DD` момента `at` в часовом поясе приложения. */
  today: (at: number) => string
  /** Безопасное для всех событие и, при наличии ограничений, его версия для конкретного подключения. */
  broadcast: (event: DomainEvent, eventFor?: EventFor<Identity>) => void
  /** Частичная запись: залогировать и разослать клиентам команду пересинхронизации. */
  onPartialWrite: (info: PartialWrite) => void
  /**
   * Отказ одного запроса пакета: клиент получит его результатом `{ error }`, остальные запросы отвечены. Здесь —
   * залогировать непредвиденное (упавшее представление); по умолчанию — ничего.
   */
  onQueryError?: (info: QueryFailure) => void
  /** Документ базы → вид для клиента (например, без служебных `_id`/`__v`). По умолчанию — как есть. */
  serialize?: <D extends object>(document: D) => D
}

export interface RunOptions {
  /** Момент вызова, мс; по умолчанию — сейчас. */
  at?: number
}

/** Версии записей ответа на пакет: запись, найденная двумя запросами или захваченная дважды, — одна. */
type AnswerVersions = Map<string, RecordVersion>

interface AddRecordsParams {
  versions: AnswerVersions
  collection: string
  records: object[]
}

interface ResolveViewParams<Identity, Actor> {
  item: Queries.View
  identity: Identity | null
  ctx: ViewContextOf<Actor>
}

/** Схемы классов реестра: имя → метод → схема (`paramsOf`). */
type ParamsRegistry = Map<string, Map<string, ParamsSchema>>

interface ParseWithParams {
  registry: ParamsRegistry
  name: string
  method: string
  params: unknown
  /** Что ищем — для текста отказа. */
  kind: 'Operation' | 'View'
}

/**
 * Параметры, разобранные схемой `@Params` метода. Методы со схемой — список операций: метод без схемы (TS-`private`
 * помощник в рантайме — обычный метод) и унаследованный `toString` — неизвестные, тот же `notFound`.
 */
const parseWith = ({ registry, name, method, params, kind }: ParseWithParams) => {
  const schema = registry.get(name)?.get(method)

  if (!schema) {
    throw new DomainError('notFound', `${kind} ${name}.${method} not found`)
  }

  const parsed = schema.safeParse(params)

  if (!parsed.success) {
    throw new ParamsError(parsed.error.issues)
  }

  return parsed.data
}

/** Отказ запроса для клиента: код и текст `DomainError`, у непредвиденной ошибки — `internal` без подробностей. */
const queryError = (error: unknown): QueryError => {
  if (error instanceof DomainError) {
    return { code: error.code, message: error.message }
  }

  return { code: 'internal', message: 'Запрос не выполнен' }
}

/** Схемы реестра классов по именам. */
const registryOf = (classes: Record<string, Function>) => {
  const registry: ParamsRegistry = new Map()

  for (const name in classes) {
    registry.set(name, paramsOf(classes[name]))
  }

  return registry
}

/** Роль, которую рантайм ждёт у классов реестра: домены — `@Domain()`, представления — `@View()`. */
const assertRoles = (classes: Record<string, Function>, kind: 'domain' | 'view') => {
  const decorator = kind === 'domain' ? '@Domain()' : '@View()'
  const registry = kind === 'domain' ? 'доменов' : 'представлений'

  for (const name in classes) {
    if (roleOf(classes[name]) !== kind) {
      throw new InjectionError(`${classes[name].name}: класс реестра ${registry} без ${decorator}`)
    }
  }
}

/** Связи, по которым ответ захватывает записи вместе с отданной: на один уровень, `HasMany` — нет. */
const CAPTURED = new Set(['reference-to', 'reference-set', 'belongs-to'])

export class DomainRuntime<T extends DomainsMap, C, Identity, Actor, V extends ViewsMap = ViewsMap> {
  /** Идентификатор запуска: после перезапуска клиенты начинают заново. */
  readonly epoch = hash()

  // calls

  private lastRevision = 0
  private queue = new QueueManager()
  private services: { [domain: string]: DomainInstance } = {}
  /** Записи, которые тронул текущий вызов: модель и id; записи счётчиков не собираются. */
  private touched = new Map<string, CollectionWrite[]>()
  private isRecording = false

  // views

  private readonly viewCache = new ViewCache()

  // injection

  /** Область рантайма: коллекции, выдача идентификаторов, домены и их сервисы — по одному экземпляру. */
  private container: Container
  private domainParams: ParamsRegistry
  private viewParams: ParamsRegistry

  // source

  private scheme: RuntimeSource<C>['scheme']
  private collections: Record<string, ReadableCollection>
  /** Модель схемы (`Worker`) → ключ коллекции протокола (`worker`). */
  private collectionOf: { [model: string]: string } = {}

  // options

  private options: RuntimeOptions<T, C, Identity, Actor, V>
  private visibility?: Visibility<Identity>

  /**
   * Сборка и проверка при старте: у классов реестров — роли `@Domain()` и `@View()`, все домены собираются в области
   * рантайма, каждое представление — пробно, в области представления. Операции и методы представлений — методы со
   * схемой `@Params`: метод без схемы, в том числе помощник класса, рантайм не вызывает.
   */
  constructor(options: RuntimeOptions<T, C, Identity, Actor, V>) {
    const { domains, views = {} as V, dataSource, counterCollection } = options
    const { scheme, collections } = dataSource
    const counter = collections[counterCollection] as unknown as CounterCollection<any>
    const ids = createIdSource(counter)
    const values = new Map<Token, unknown>([
      [Collections, collections],
      [Ids, ids]
    ])

    assertRoles(domains, 'domain')
    assertRoles(views, 'view')

    this.options = options
    if (options.visibility) {
      this.visibility = new Visibility(options.visibility, scheme.collectionsScheme)
    }
    this.scheme = scheme
    this.collections = collections as unknown as Record<string, ReadableCollection>
    this.container = new Container({ where: 'в рантайме', values })

    for (const name in domains) {
      this.services[name] = this.container.get(domains[name]) as DomainInstance
    }

    for (const name in views) {
      this.viewScope(new ViewReads()).get(views[name])
    }

    this.domainParams = registryOf(domains)
    this.viewParams = registryOf(views)

    for (const collection in scheme.collectionsScheme) {
      this.collectionOf[scheme.collectionsScheme[collection].name] = collection
    }

    const counterModel = scheme.collectionsScheme[counterCollection as string].name

    dataSource.subscribeWrites((write) => {
      if (!this.isRecording || write.model === counterModel) {
        return
      }

      // Драйвер памяти меняет объект на месте. Для проверки выхода из фильтра нужна прежняя версия.
      const key = `${write.model}:${write.id}`
      const writes = this.touched.get(key) ?? []

      writes.push(structuredClone(write))
      this.touched.set(key, writes)
    })
  }

  /** Последняя выданная ревизия. */
  get revision() {
    return this.lastRevision
  }

  /** Экземпляр класса из области рантайма — домен, сервис или значение по токену; собирается при первом обращении. */
  get<I>(Class: Token<I>) {
    return this.container.get(Class)
  }

  // calls

  /**
   * Выполнить вызов от имени идентичности или системы (`null`); ответ — событие, оно же уходит всем. Параметры проверяет
   * схема операции ещё до очереди: операции нет — `notFound`, не прошли — `ParamsError`; дальше идёт разобранное значение.
   * `opts.at` — момент вызова вместо текущего (посев истории): от него же считается `today`. Упал после первой записи —
   * `onPartialWrite`.
   */
  async run<D extends keyof T & string, M extends keyof DomainRoutes<T>[D] & string>(
    call: { domain: D; method: M; params: DomainRoutes<T>[D][M]['params'] },
    identity: Identity | null,
    opts: RunOptions = {}
  ) {
    const params = this.parseParams(call)

    return this.queue.add(async () => {
      const actor = identity === null ? null : await this.options.resolveActor(identity)
      const at = opts.at ?? Date.now()
      const ctx: DomainContextOf<Actor> = { actor, at, today: this.options.today(at) }

      this.assertAccess(call, actor)

      this.touched.clear()
      this.isRecording = true

      try {
        const result = await this.services[call.domain][call.method](params, ctx)

        this.isRecording = false

        // Пока драйвер читает итоговые записи, ответ на запрос ещё относится к предыдущей ревизии.
        const { changes, invalidatedViews, versions } = await this.changesOf()
        const event: DomainEvent<DomainRoutes<T>[D][M]['answer']> = {
          epoch: this.epoch,
          revision: ++this.lastRevision,
          domain: call.domain,
          method: call.method,
          params,
          ctx,
          result: result as DomainRoutes<T>[D][M]['answer'],
          changes,
          invalidatedViews
        }

        const eventFor = this.visibility?.project(event, versions)

        if (eventFor) {
          const common = eventFor(null)
          const own = identity === null ? event : eventFor(identity)

          this.options.broadcast(common, eventFor)

          // Ответ операции принадлежит вызывающему. Изменённые записи — только в его области видимости.
          return { ...event, changes: own.changes }
        }

        this.options.broadcast(event)
        return event
      } catch (error) {
        this.isRecording = false

        if (this.touched.size > 0) {
          this.viewCache.reset()
          this.options.onPartialWrite({ call, writes: this.touched.size, error })
        }

        throw error
      } finally {
        this.touched.clear()
      }
    })
  }

  /**
   * Доступ к операции по декоратору: `@Allow` — роли актора (`access.rolesOf`), суперроль и система проходят;
   * `@System` — только система. Отказ — `forbidden` до тела метода, без записей и ревизии.
   */
  private assertAccess({ domain, method }: DomainCall, actor: Actor | null) {
    const { access, domains } = this.options
    const roles = actor === null ? null : (access?.rolesOf(actor) ?? [])
    const check = { Class: domains[domain], method, roles }
    const refusal = accessRefusal({ ...check, superRole: access?.superRole, labelOf: access?.labelOf })

    if (refusal !== null) {
      throw new DomainError('forbidden', refusal)
    }
  }

  /** Параметры вызова, разобранные схемой `@Params` операции; метод без схемы — неизвестная операция. */
  private parseParams({ domain, method, params }: DomainCall) {
    return parseWith({ registry: this.domainParams, name: domain, method, params, kind: 'Operation' })
  }

  /** Новые версии тронутых записей: каждая читается из базы после операции, нет в базе — удалена. */
  private async changesOf() {
    const changes: RecordVersion[] = []

    const versions: ViewChange[] = []

    for (const writes of this.touched.values()) {
      const { model, id } = writes[0]
      const collection = this.collectionOf[model]
      const record = await this.collections[collection].get(id)

      const snapshot = this.visibility?.restricted(collection) ? structuredClone(record) : record

      versions.push({ collection, id, record: snapshot, writes })
      changes.push({ collection, id, record: record && this.serialize(record) })
    }

    const invalidatedViews = this.viewCache.invalidate(versions, this.options.today(Date.now()))
    return { changes, invalidatedViews, versions }
  }

  // queries

  /**
   * Пакет запросов клиента — мимо очереди вызовов, поэтому чтение может застать операцию на середине: итоговые версии
   * принесёт её событие. Сначала каждый запрос пакета, затем захват записей, на которые ведут ссылки отданных записей,
   * на один уровень. Отказ запроса — его результат `{ error }`: остальные запросы пакета отвечены. Ответ несёт эпоху и
   * ревизию, последнюю выданную до начала расчёта: всё, что было до неё, ответ учёл, — по ней клиент склеивает ответ с
   * событиями, пришедшими в другом порядке.
   */
  async query({ queries }: QueryBatch, identity: Identity | null = null): Promise<QueryAnswer> {
    const revision = this.lastRevision
    const versions: AnswerVersions = new Map()
    const results: QueryResult[] = []
    const viewer = { ctx: null as ViewContextOf<Actor> | null }

    for (const item of queries) {
      try {
        if (item.kind === 'view') {
          viewer.ctx ??= await this.viewContext(identity)
          results.push(await this.resolveView({ item, identity, ctx: viewer.ctx }))
          continue
        }

        results.push(await this.resolve(item, versions, identity))
      } catch (error) {
        this.options.onQueryError?.({ query: item, error })
        results.push({ error: queryError(error) })
      }
    }

    await this.capture(versions, identity)

    return { epoch: this.epoch, revision, records: [...versions.values()], results }
  }

  /** Один запрос пакета: записи — в ответ, результат — их id или число. */
  private async resolve(
    item: Exclude<Query, Queries.View>,
    versions: AnswerVersions,
    identity: Identity | null
  ): Promise<QueryResult> {
    if (
      typeof item.collection !== 'string' ||
      !Object.prototype.hasOwnProperty.call(this.scheme.collectionsScheme, item.collection)
    ) {
      throw new DomainError('notFound', `Collection ${item.collection} not found`)
    }

    const collection = this.visibleCollection(item.collection, identity)

    if (item.kind === 'count') {
      const count = await collection.count(item.where ?? {})

      return { count }
    }

    if (item.kind === 'get') {
      const found = await this.findByIds(item.collection, item.ids, identity)

      return { ids: this.addRecords({ versions, collection: item.collection, records: found }) }
    }

    const opts = { order: item.order, limit: item.limit }
    const found = await collection.findBy(item.where ?? {}, opts)

    return { ids: this.addRecords({ versions, collection: item.collection, records: found }) }
  }

  // views

  /** Контекст представлений пакета: актор по идентичности (`null` — без неё) и сегодняшний день. */
  private async viewContext(identity: Identity | null): Promise<ViewContextOf<Actor>> {
    const actor = identity === null ? null : await this.options.resolveActor(identity)

    return { actor, today: this.options.today(Date.now()) }
  }

  /** Ключ учитывает и параметры, и идентичность зрителя. Условия чтений в ответ не попадают. */
  private async resolveView({ item, identity, ctx }: ResolveViewParams<Identity, Actor>) {
    const params = parseWith({
      registry: this.viewParams,
      name: item.view,
      method: item.method,
      params: item.params,
      kind: 'View'
    })
    const key = JSON.stringify([item.view, item.method, params, identity])

    return this.viewCache.resolve(key, ctx.today, (reads) => {
      const ViewClass = (this.options.views as ViewsMap)[item.view]
      const instance = this.viewScope(reads, identity).get(ViewClass) as ViewInstance

      return instance[item.method](params, ctx)
    })
  }

  /**
   * Область представления — дочерняя область рантайма на один расчёт: коллекции в ней только на чтение и с учётом
   * прочитанного, выдачи идентификаторов нет, экземпляры области рантайма в неё не попадают — их чтения прошли бы мимо
   * учёта.
   */
  private viewScope(reads: ViewReads, identity: Identity | null = null) {
    const collections = this.readOnlyCollections(reads, identity)
    const values = new Map<Token, unknown>([[Collections, collections]])

    return this.container.child({ where: 'в представлении', values })
  }

  /** Запоминаем вызов метода и его условия, в том числе у сервисов представления. Запись запрещена. */
  private readOnlyCollections(reads: ViewReads, identity: Identity | null) {
    const collections = this.collections

    return new Proxy(collections, {
      get: (target, name) => {
        const collection = target[name as string]

        if (typeof name !== 'string' || !collection) {
          return collection
        }

        const visible = this.visibleCollection(name, identity)

        return new Proxy(collection, {
          get: (inner, method) => {
            const member = inner[method as keyof ReadableCollection]

            if (typeof member !== 'function') {
              return member
            }

            if (WRITES.has(method as string)) {
              throw new DomainError('forbidden', `View cannot write ${name}.${String(method)}`)
            }

            return (...args: unknown[]) => {
              if (method === 'getExternalRelations') {
                // Внешние ссылки читаются по таблицам, их меняют записи ссылающихся моделей.
                const model = this.scheme.collectionsScheme[name].name

                for (const ref of this.scheme.models[model].refscheme.inverseRefs) {
                  if (this.visibility?.restricted(this.collectionOf[ref.model])) {
                    throw new DomainError('forbidden', 'Restricted external relations')
                  }

                  reads.track(this.collectionOf[ref.model], 'getAll', undefined)
                }
              }

              // Смена видимости меняет даже count и exists при прежних id и полях фильтра.
              if (this.visibility?.restricted(name)) {
                reads.track(name, 'getAll', undefined)
              } else {
                reads.track(name, String(method), args[0])
              }

              const read = Reflect.get(visible, method)

              if (typeof read !== 'function') {
                throw new DomainError('forbidden', `Restricted read ${name}.${String(method)}`)
              }

              return Reflect.apply(read, visible, args)
            }
          }
        })
      }
    })
  }

  /**
   * Захват по ссылкам: у каждой записи ответа — поля `ReferenceTo`, `ReferenceSet`, `BelongsTo` по карте связей схемы
   * (общей и её формы); цели, которых в ответе нет, читаются одним запросом на коллекцию. Захваченные записи сами дальше
   * не захватывают.
   */
  private async capture(versions: AnswerVersions, identity: Identity | null) {
    const wanted = new Map<string, Set<IType>>()

    for (const { collection, record } of versions.values()) {
      const { name } = this.scheme.collectionsScheme[collection]
      const refs = this.scheme.referencesOf(name, record as object)

      for (const address in refs) {
        const ref = refs[address]
        const target = this.collectionOf[ref.model]

        if (!CAPTURED.has(ref.refType) || !target) {
          continue
        }

        const value = getGuaranteedValueByAddress(record as object, address) as IType | IType[] | null
        const ids = Array.isArray(value) ? value : [value]

        for (const id of ids) {
          if (id !== null && !versions.has(`${target}:${id}`)) {
            wanted.set(target, (wanted.get(target) ?? new Set<IType>()).add(id))
          }
        }
      }
    }

    for (const [collection, ids] of wanted) {
      const found = await this.findByIds(collection, [...ids], identity)

      this.addRecords({ versions, collection, records: found })
    }
  }

  private visibleCollection(name: string, identity: Identity | null) {
    const source = this.collections[name]
    const idKey = this.scheme.collectionsScheme[name].identifierKey as string

    return this.visibility?.collection(name, source, idKey, identity) ?? source
  }

  private async findByIds(collection: string, ids: IType[], identity: Identity | null) {
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' && typeof id !== 'number')) {
      throw new DomainError('params', 'Expected an array of identifiers')
    }

    const idKey = this.scheme.collectionsScheme[collection].identifierKey as string
    const rows = await this.collections[collection].findBy({ [idKey]: { in: ids } })

    return this.visibility?.filter(collection, identity, rows) ?? rows
  }

  /** Записи — в версии ответа; результат — их id. */
  private addRecords({ versions, collection, records }: AddRecordsParams) {
    const idKey = this.scheme.collectionsScheme[collection].identifierKey as string

    return records.map((record) => {
      const id = record[idKey as keyof object] as IType

      versions.set(`${collection}:${id}`, { collection, id, record: this.serialize(record) })
      return id
    })
  }

  /**
   * Документ для клиента — копией: in-memory драйвер отдаёт живые объекты, и следующая операция в очереди поменяла бы
   * событие или ответ раньше, чем они ушли по сети.
   */
  private serialize<D extends object>(document: D) {
    const { serialize } = this.options

    return structuredClone(serialize ? serialize(document) : document)
  }
}
