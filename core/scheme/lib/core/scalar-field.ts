import type { ModelScheme } from '../storages/metadata.storage'
import type { KeyOfType } from '../utils'

export type ScalarValue = string | number | boolean | null

/** Поле верхнего уровня с одним значением, общее для всех вариантов записи. */
export type ScalarField<T> = KeyOfType<T, ScalarValue> & keyof T & string

/** Проверка по схеме для составных индексов и группировки. */
export const isScalarField = (model: ModelScheme, field: string) => {
  if (model.identifier.propertyKey === field) {
    return true
  }

  if (model.type === 'discriminated' && model.discriminatorKey === field) {
    return true
  }

  const property = model.properties.find((item) => item.propertyKey === field)

  if (property) {
    return ['string', 'number', 'boolean', 'literal'].includes(property.primitive.type)
  }

  return model.references.some((reference) => {
    return (
      reference.propertyKey === field &&
      ['reference-to', 'belongs-to', 'owner', 'owner-fallback'].includes(reference.refType)
    )
  })
}
