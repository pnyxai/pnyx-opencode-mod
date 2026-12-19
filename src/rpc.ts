import { Rpc } from '@opencode/plugin/rpc'

/** Any JSON object; the server and the TUI share their types through `core.ts`. */
const OBJECT = { type: 'object' } as const
const TEXT = { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } as const
const SESSION = { type: 'object', properties: { sessionID: { type: 'string' } } } as const
const ERROR = { type: 'object', properties: { error: { type: ['string', 'null'] } }, required: ['error'] } as const

/** How the TUI part talks to the server part, which holds the state and every request to PNYX. */
export const Pnyx = Rpc.define({
  id: 'pnyx',
  methods: {
    /** Everything the band and the dialogs draw for one session (`Snapshot`). */
    state: { input: SESSION, output: OBJECT },
    /** `/pnyx …` as typed after the command, answered in words. */
    command: {
      input: { type: 'object', properties: { sessionID: { type: 'string' }, args: { type: 'string' } } },
      output: TEXT,
    },
    setUrl: { input: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] }, output: ERROR },
    saveMap: { input: { type: 'object', properties: { map: OBJECT }, required: ['map'] }, output: ERROR },
    setMode: { input: { type: 'object', properties: { mode: { type: 'string' } }, required: ['mode'] }, output: TEXT },
    keepChanges: { input: OBJECT, output: OBJECT },
    /** The first-start proposal left for now: the next session offers it again. */
    notNow: { input: OBJECT, output: OBJECT },
    /** The TUI shows the question `id`, so the server waits for its answer. */
    seen: { input: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, output: OBJECT },
    answer: {
      input: {
        type: 'object',
        properties: { id: { type: 'string' }, pressed: { enum: ['yes', 'no'] } },
        required: ['id', 'pressed'],
      },
      output: OBJECT,
    },
  },
  events: {
    changed: { schema: { type: 'object', properties: { sessionID: { type: ['string', 'null'] } } } },
    ask: {
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          sessionID: { type: 'string' },
          pick: { type: 'string' },
          from: { type: 'string' },
          until: { type: 'number' },
        },
        required: ['id', 'sessionID', 'pick', 'from', 'until'],
      },
    },
    notice: {
      schema: {
        type: 'object',
        properties: { sessionID: { type: ['string', 'null'] }, text: { type: 'string' } },
        required: ['text'],
      },
    },
  },
})
