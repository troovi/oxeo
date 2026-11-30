import { createCase } from '../tools'
import { mock } from '../..'

/** Пустой объект в поле `json` — значение, а не отсутствие поля: драйвер хранит его при создании записи. */
export const caseAAB = createCase('#AAB - Empty json object is kept on creating', {
  execute: async (kit) => {
    await kit.addRevisorWorker({ workerId: 19, avatar: {} as never })
  },
  expectations: {
    tables: {},
    scheme: {
      worker: [mock.Revisor({ workerId: 19, avatar: {} as never })]
    }
  }
})
