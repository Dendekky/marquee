import { test } from 'node:test'
import assert from 'node:assert/strict'
import { groupArrivals, type ArrivalRow } from './recent.ts'

const DAY = 24 * 60 * 60 * 1000
const T = 1_790_000_000_000

function row(over: Partial<ArrivalRow>): ArrivalRow {
  return {
    mediaId: 1, kind: 'movie', title_key: 'x', title: 'X', year: null,
    series_title: null, season: null, episode: null, arrived: T,
    poster: null, backdrop: null, metaName: null, metaYear: null,
    ...over,
  }
}

test('a film with several encodes is one arrival', () => {
  const rows = [
    row({ mediaId: 1, title_key: 'dune:2021', title: 'Dune', arrived: T }),
    row({ mediaId: 2, title_key: 'dune:2021', title: 'Dune', arrived: T - 1000 }),
  ]
  const out = groupArrivals(rows, 10)
  assert.equal(out.length, 1)
  assert.equal(out[0].id, 'local:movie:dune%3A2021')
  assert.equal(out[0].poster, '/api/thumb/1', 'the newest file supplies the art')
})

test('a season drop is one card counting its episodes', () => {
  const rows = [1, 2, 3, 4].map((e) =>
    row({ mediaId: 10 + e, kind: 'episode', series_title: 'Severance', season: 2, episode: e, arrived: T - e * 60_000 }),
  )
  const out = groupArrivals(rows, 10)
  assert.equal(out.length, 1)
  assert.deepEqual([out[0].type, out[0].name, out[0].episodes, out[0].season], ['series', 'Severance', 4, 2])
})

test('episodes older than a day are not counted with the newest one', () => {
  const rows = [
    row({ mediaId: 1, kind: 'episode', series_title: 'From', season: 3, episode: 5, arrived: T }),
    row({ mediaId: 2, kind: 'episode', series_title: 'From', season: 3, episode: 4, arrived: T - 7 * DAY }),
  ]
  const out = groupArrivals(rows, 10)
  assert.equal(out.length, 1)
  assert.equal(out[0].episodes, 1, 'last week\'s episode was already "new" last week')
})

test('a show whose fresh episodes span seasons drops the season label', () => {
  const rows = [
    row({ mediaId: 1, kind: 'episode', series_title: 'Dark', season: 2, episode: 1, arrived: T }),
    row({ mediaId: 2, kind: 'episode', series_title: 'Dark', season: 1, episode: 10, arrived: T - 1000 }),
  ]
  assert.equal(groupArrivals(rows, 10)[0].season, undefined)
})

test('the TMDb name wins and the series id is built from it', () => {
  const rows = [row({ kind: 'episode', series_title: 'Boku No Hero Academia', season: 1, episode: 1, metaName: 'My Hero Academia', metaYear: 2016 })]
  const out = groupArrivals(rows, 10)
  assert.equal(out[0].name, 'My Hero Academia')
  assert.equal(out[0].year, 2016)
  assert.equal(out[0].id, 'local:series:My%20Hero%20Academia')
})

test('limit counts works, not files', () => {
  const rows = [
    row({ mediaId: 1, title_key: 'a', arrived: T }),
    row({ mediaId: 2, title_key: 'a', arrived: T - 1 }),
    row({ mediaId: 3, title_key: 'b', arrived: T - 2 }),
    row({ mediaId: 4, title_key: 'c', arrived: T - 3 }),
  ]
  assert.deepEqual(groupArrivals(rows, 2).map((a) => a.id), ['local:movie:a', 'local:movie:b'])
})
