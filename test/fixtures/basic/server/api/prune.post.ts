// Nur im Test: Der Scheduler startet unter vitest nicht (std-env isTest), deshalb den Task direkt auslösen.
import { runTask } from 'nitropack/runtime'

export default defineEventHandler(() => runTask('ipx-file-cache:prune'))
