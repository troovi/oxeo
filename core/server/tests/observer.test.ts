import { describe, expect, test } from 'vitest'

import { observeChanges } from '../lib/core/changes-tracker/observer'
import { cases } from './observer/cases'

describe('observeChanges', () => {
  test('в новой структуре не остаются прокси из разворота массива и вложенных полей', () => {
    const source = { items: [{ info: { count: 1 } }] }

    const { nextState } = observeChanges(source, (draft) => {
      draft.items[0].info.count = 2
      draft.items = [...draft.items, { info: draft.items[0].info }]
      draft.items.push({ info: draft.items[1].info })
    })

    expect(structuredClone(nextState)).toEqual({
      items: Array.from({ length: 3 }, () => ({ info: { count: 2 } }))
    })
    expect(source.items[0].info.count).toBe(1)
  })

  test.each(cases)('$name', ({ test: testCase }) => {
    const prevSource = JSON.stringify(testCase.source)
    const { nextState, dirtyPaths } = observeChanges(testCase.source as any, testCase.mutate as any)

    expect(nextState).toEqual(testCase.expect)

    if (testCase.expectDirtyPaths) {
      expect(dirtyPaths).toEqual(testCase.expectDirtyPaths)
    }

    expect(JSON.stringify(testCase.source)).toBe(prevSource)
  })
})
