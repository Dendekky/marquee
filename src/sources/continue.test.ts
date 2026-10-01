import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pickNextEpisode, isFinished, onePerSeries } from './continue.ts'

const ep = (id: number, season: number, episode: number, duration = 1800) => ({ id, season, episode, duration, title: `E${episode}`, title_key: `show:s${season}e${episode}` })
const eps = [ep(1, 1, 1), ep(2, 1, 2), ep(3, 1, 3), ep(4, 2, 1)]
const P = (entries: [number, number, number, number][]) => new Map(entries.map(([id, position, watched, at]) => [id, { position, watched, updated_at: at }]))

test('finished means the watched flag or past 90%', () => {
  assert.equal(isFinished({ position: 100, watched: 1 }, 1800), true)
  assert.equal(isFinished({ position: 1700, watched: 0 }, 1800), true)
  assert.equal(isFinished({ position: 900, watched: 0 }, 1800), false)
  assert.equal(isFinished(undefined, 1800), false)
})

test('no history: the first episode', () => {
  assert.deepEqual(pickNextEpisode(eps, new Map())?.row.id, 1)
  assert.equal(pickNextEpisode(eps, new Map())?.reason, 'first')
})

test('an episode left part-way is resumed', () => {
  const pick = pickNextEpisode(eps, P([[1, 1750, 1, 10], [2, 600, 0, 20]]))
  assert.deepEqual([pick?.row.id, pick?.position, pick?.reason], [2, 600, 'resume'])
})

test('after finishing an episode, the next one is offered, across a season boundary', () => {
  const pick = pickNextEpisode(eps, P([[3, 0, 1, 30]]))
  assert.deepEqual([pick?.row.id, pick?.reason], [4, 'next'])
})

test('finished episodes further on are skipped', () => {
  // Watched 1 and 3; just finished 1 -> next unfinished after 1 is 2.
  const pick = pickNextEpisode(eps, P([[3, 0, 1, 5], [1, 0, 1, 50]]))
  assert.equal(pick?.row.id, 2)
})

test('everything watched: nothing to offer', () => {
  assert.equal(pickNextEpisode(eps, P([[1, 0, 1, 1], [2, 0, 1, 2], [3, 0, 1, 3], [4, 0, 1, 4]])), null)
})

test('a few seconds into an episode does not count as resuming it', () => {
  const pick = pickNextEpisode(eps, P([[1, 0, 1, 10], [2, 12, 0, 20]]))
  assert.deepEqual([pick?.row.id, pick?.reason], [2, 'next'])
})

test('release debris is not an episode title', async () => {
  const { episodeTitle } = await import('./continue.ts')
  assert.equal(episodeTitle('1080p x265 ELiTE', 1), 'Episode 1')
  assert.equal(episodeTitle('720p BluRay Farda DL', 2), 'Episode 2')
  assert.equal(episodeTitle('The Scoop on U.A. Class 1-A', 1), 'The Scoop on U.A. Class 1-A')
  assert.equal(episodeTitle('Strange Love', 1), 'Strange Love')
  assert.equal(episodeTitle('', 7), 'Episode 7')
})

test('a leading separator left by the file name is dropped', async () => {
  const { episodeTitle } = await import('./continue.ts')
  assert.equal(episodeTitle('- Everybody Hates Snow Day', 13), 'Everybody Hates Snow Day')
})

test('Continue Watching shows a series once, at the episode touched last', () => {
  const rows = [
    { id: 'e3', seriesId: 'local:series:Pluribus', at: 3 },
    { id: 'film', at: 2 },
    { id: 'e1', seriesId: 'local:series:Pluribus', at: 1 },
    { id: 's2e1', seriesId: 'local:series:Severance', at: 0 },
  ]
  assert.deepEqual(onePerSeries(rows).map((r) => r.id), ['e3', 'film', 's2e1'])
})
