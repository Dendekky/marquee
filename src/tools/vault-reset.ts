/**
 * Forget the private library's PIN, for when it has been forgotten.
 *
 *   npm run vault:reset
 *
 * Needs access to this machine, which is the point: the PIN guards the app,
 * and whoever can run this could open the folder directly anyway. The next
 * visit to the lock screen asks for a new PIN. Watch history is untouched.
 * A running server keeps its unlocked sessions until restarted or idle.
 */
import { db } from '../db.ts'

const removed = db.prepare('DELETE FROM vault').run()
console.log(removed.changes ? 'PIN removed. Open the lock screen to choose a new one.' : 'No PIN was set.')
