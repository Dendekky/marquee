// ---------------------------------------------------------------- helpers

const $ = (id) => document.getElementById(id)

async function api(path, options) {
  const response = await fetch(path, options)
  if (!response.ok) throw new Error(`${response.status} ${response.statusText}`)
  return response.json()
}

/**
 * The UI is one long-lived page, and a TV app can keep it open for days.
 * Each time the viewer lands on the home screen (never mid-film) the page
 * compares the server's UI build with the one it loaded and reloads itself
 * if the files on disk have changed since.
 */
let uiBuild = null
async function checkUiBuild() {
  try {
    const { ui } = await api('/api/status')
    if (!ui) return
    if (uiBuild === null) uiBuild = ui
    else if (ui !== uiBuild && !$('player').classList.contains('open')) location.reload()
  } catch {}
}

function post(path, body) {
  return api(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => {})
}

/** Like api(), but surfaces the server's own error message. */
async function apiStrict(path, options) {
  const response = await fetch(path, options)
  if (!response.ok) {
    const body = await response.json().catch(() => ({}))
    throw new Error(body.error || `${response.status} ${response.statusText}`)
  }
  return response.json()
}

function esc(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  )
}

function pad(n) {
  return String(n).padStart(2, '0')
}

function fmtTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const s = Math.floor(seconds)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`
}

function fmtRuntime(seconds) {
  if (!seconds) return ''
  const m = Math.round(seconds / 60)
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`
}

// A TV browser: drives focus with a D-pad, and its media pipeline has its own rules.
const IS_TV = /web0s|webos|smart-?tv|aft[a-z]|firetv|silk|tizen/i.test(navigator.userAgent)

const ICON = {
  play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>',
  lock: '<svg viewBox="0 0 24 24"><path d="M18 8h-1V6c0-2.76-2.24-5-5-5S7 3.24 7 6v2H6c-1.1 0-2 .9-2 2v10c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V10c0-1.1-.9-2-2-2zm-6 9c-1.1 0-2-.9-2-2s.9-2 2-2 2 .9 2 2-.9 2-2 2zm3.1-9H8.9V6c0-1.71 1.39-3.1 3.1-3.1 1.71 0 3.1 1.39 3.1 3.1v2z"/></svg>',
  volume: '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>',
  muted: '<svg viewBox="0 0 24 24"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/></svg>',
}

// ------------------------------------------------------------- capabilities

/**
 * What this player can decode, reported to the server with every stream
 * request. A desktop browser ends up with roughly "h264,vp9,av1,aac,mp3,opus";
 * an LG TV adds hevc, ac3 and eac3 -- and gets its MKVs remuxed instead of
 * transcoded as a result.
 */
const CAPS = (() => {
  const v = document.createElement('video')
  const ok = (type) => v.canPlayType(type) !== ''
  const caps = ['h264', 'aac', 'mp3']
  if (ok('video/mp4; codecs="hvc1.1.6.L153.B0"') || ok('video/mp4; codecs="hev1.1.6.L153.B0"')) caps.push('hevc')
  if (ok('video/webm; codecs="vp9"')) caps.push('vp9', 'webm')
  if (ok('video/webm; codecs="vp8"')) caps.push('vp8')
  if (ok('video/mp4; codecs="av01.0.08M.08"')) caps.push('av1')
  if (ok('video/mp4; codecs="avc1.640028, ac-3"')) caps.push('ac3')
  if (ok('video/mp4; codecs="avc1.640028, ec-3"')) caps.push('eac3')
  if (ok('audio/ogg; codecs="opus"') || ok('video/webm; codecs="opus"')) caps.push('opus')
  if (ok('audio/ogg; codecs="vorbis"')) caps.push('vorbis')
  if (ok('audio/flac') || ok('audio/ogg; codecs="flac"')) caps.push('flac')
  if (ok('video/x-matroska; codecs="avc1.640028"')) caps.push('mkv')
  if (IS_TV) {
    // Measured on an LG webOS 22 set, driving its <video> from the inspector:
    // the pipeline stalls ~320 KB into any progressive MP4 (`nodirect`), and
    // stops demuxing a streamed fragmented MP4 after its second fragment,
    // whatever the fragment layout. An MPEG transport stream plays for as long
    // as it is fed (`ts`), with H.264, HEVC, AAC and AC-3 copied straight in.
    // E-AC-3 stalls it even inside TS, so that one is left to be re-encoded.
    return [...caps.filter((c) => c !== 'eac3'), 'nodirect', 'ts'].join(',')
  }
  return caps.join(',')
})()

const streamsUrl = (type, id) => `/api/streams/${type}/${encodeURIComponent(id)}?caps=${encodeURIComponent(CAPS)}`

// ------------------------------------------------------------------ cards

function card(item, { wide = false, progress = null } = {}) {
  const el = document.createElement('a')
  el.className = `card${wide ? ' wide' : ''}`
  el.href = `#/title/${item.type}/${encodeURIComponent(item.id)}`

  const badge = item.type === 'collection' ? '<span class="badge">Collection</span>' : ''
  const tick = item.watched ? '<span class="tick" title="Watched">✓</span>' : ''
  const caption = item.subtitle ?? [item.year, item.description].filter(Boolean).join(' · ')
  const pct = progress ?? item.progress
  const bar = pct
    ? `<span class="progress-bar"><i style="width:${Math.round(pct * 100)}%"></i></span>`
    : ''

  el.innerHTML = `
    <div class="poster">${badge}${tick}<span>${esc(item.name)}</span>${bar}</div>
    <h3>${esc(item.name)}</h3>
    <p>${esc(caption)}</p>`

  const src = wide ? (item.backdrop ?? item.poster) : item.poster
  if (src) {
    const img = new Image()
    img.loading = 'lazy'
    img.alt = ''
    img.addEventListener('load', () => img.classList.add('loaded'))
    img.addEventListener('error', () => img.remove())
    img.src = src
    el.querySelector('.poster').append(img)
  }
  return el
}

/** "en" -> "English" in the viewer's own language, falling back to the code. */
function languageName(code) {
  try {
    const name = new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' }).of(code)
    return name && name !== code ? name : code.toUpperCase()
  } catch {
    return String(code).toUpperCase()
  }
}

function fmtCount(n) {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n)
}

/** Search results: titles, people, genres, episodes, in that order. */
async function searchPage(q) {
  if (search.value.trim() !== q) search.value = q
  if (q.length < 2) { view.innerHTML = '<div class="empty">Type at least two letters.</div>'; return }
  view.innerHTML = '<div class="empty">Searching…</div>'
  const r = await api(`/api/search?q=${encodeURIComponent(q)}`)
  view.replaceChildren()
  const total = r.titles.length + r.people.length + r.genres.length + r.episodes.length
  const head = document.createElement('div')
  head.className = 'search-head'
  head.innerHTML = `<h1>Results for “${esc(q)}”</h1><p>${total ? `${total} match${total === 1 ? '' : 'es'}` : 'Nothing found'}</p>`
  view.append(head)
  if (!total) return

  if (r.genres.length || r.people.length) {
    const chips = document.createElement('div')
    chips.className = 'search-chips'
    for (const g of r.genres) {
      chips.insertAdjacentHTML('beforeend', `<a class="chip" href="#/movies?genre=${encodeURIComponent(g)}">${esc(g)} films</a><a class="chip" href="#/tv?genre=${encodeURIComponent(g)}">${esc(g)} shows</a>`)
    }
    view.append(chips)
  }
  if (r.people.length) {
    const row = document.createElement('section')
    row.className = 'row cast-row'
    row.innerHTML = '<h2>People</h2><div class="cast"></div>'
    const wrap = row.querySelector('.cast')
    for (const p of r.people) {
      const initials = p.name.split(/\s+/).slice(0, 2).map((w) => w[0] ?? '').join('')
      wrap.insertAdjacentHTML('beforeend', `<a class="person" href="#/person/${encodeURIComponent(p.name)}"><div class="face">${p.profile ? `<img src="${esc(p.profile)}" alt="">` : `<span>${esc(initials)}</span>`}</div><div class="who">${esc(p.name)}</div><div class="as">${p.count} title${p.count === 1 ? '' : 's'}</div></a>`)
    }
    view.append(row)
  }
  if (r.titles.length) {
    const sec = document.createElement('section')
    sec.className = 'section'
    sec.innerHTML = '<h2>Titles</h2><div class="grid tight"></div>'
    sec.querySelector('.grid').append(...r.titles.map((t) => card(t)))
    view.append(sec)
  }
  if (r.episodes.length) {
    const sec = document.createElement('section')
    sec.className = 'section'
    sec.innerHTML = '<h2>Episodes</h2><div class="episodes"></div>'
    const list = sec.querySelector('.episodes')
    for (const e of r.episodes) {
      const row = document.createElement('button')
      row.className = 'episode'
      row.innerHTML = `
        <span class="num">${e.episode}</span>
        <span class="thumb">${e.still || e.poster ? `<img alt="" src="${esc(e.still ?? e.poster)}">` : ''}${ICON.play}</span>
        <span class="ep-text"><h4>${esc(e.title)}</h4><span class="sub">${esc(e.show)} · S${pad(e.season)}E${pad(e.episode)}</span></span>
        <span class="dur"></span>`
      row.addEventListener('click', async () => {
        const full = await api(`/api/meta/series/${encodeURIComponent(e.seriesId)}`)
        const video = full.videos.find((v) => v.id === e.id)
        if (video) playEpisode(full, video)
      })
      list.append(row)
    }
    view.append(sec)
  }
}

/** A person: everything in the library they appear in, with the role. */
async function person(name) {
  view.innerHTML = '<div class="empty">Loading…</div>'
  const data = await api(`/api/person/${encodeURIComponent(name)}`)
  view.replaceChildren()
  const head = document.createElement('section')
  head.className = 'person-head'
  const initials = name.split(/\s+/).slice(0, 2).map((w) => w[0] ?? '').join('')
  head.innerHTML = `
    <a class="back" href="javascript:history.back()"><svg viewBox="0 0 24 24"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>Back</a>
    <div class="face">${data.person.profile ? `<img src="${esc(data.person.profile)}" alt="">` : `<span>${esc(initials)}</span>`}</div>
    <div><h1>${esc(name)}</h1><p>${data.titles.length} title${data.titles.length === 1 ? '' : 's'} in your library</p></div>`
  view.append(head)
  if (!data.titles.length) { view.insertAdjacentHTML('beforeend', '<div class="empty">Nothing else of theirs here.</div>'); return }
  const grid = document.createElement('div')
  grid.className = 'grid tight'
  grid.append(...data.titles.map((t) => card({ ...t, subtitle: [t.year, t.role].filter(Boolean).join(' · ') })))
  view.append(grid)
}

/** The people in it: headshots where TMDb has them, initials where it does not. */
function castRow(cast) {
  const row = document.createElement('section')
  row.className = 'row cast-row'
  row.innerHTML = '<h2>Cast</h2><div class="cast"></div>'
  const wrap = row.querySelector('.cast')
  for (const c of cast) {
    const el = document.createElement('a')
    el.className = 'person'
    el.href = `#/person/${encodeURIComponent(c.name)}`
    const initials = c.name.split(/\s+/).slice(0, 2).map((w) => w[0] ?? '').join('')
    el.innerHTML = `
      <div class="face">${c.profile ? `<img src="${esc(c.profile)}" alt="">` : `<span>${esc(initials)}</span>`}</div>
      <div class="who">${esc(c.name)}</div>
      ${c.character ? `<div class="as">${esc(c.character)}</div>` : ''}`
    wrap.append(el)
  }
  return row
}

/** Where cues that can no longer occur are moved to: a thousand hours in. */
const PARKED = 3_600_000

/** What makes two subtitle tracks "the same choice" across releases: language, and whether it is the SDH/HI one. */
/**
 * A per-device correction added to every subtitle cue. A TV's picture runs
 * behind its clock by its own processing latency, the same amount for every
 * title, so it is set once here rather than per file.
 */
function deviceLead() {
  try { const v = Number(localStorage.getItem('marquee.cue.device')); return Number.isFinite(v) ? v : 0 } catch { return 0 }
}
function setDeviceLead(v) {
  try { localStorage.setItem('marquee.cue.device', String(Math.round(v * 1000) / 1000)) } catch {}
}

const trackKey = (t) => `${(t?.lang || '').toLowerCase()}|${t?.hi ? 1 : 0}`

const CUE_SIZES = [['small', 'Small', '0.9em'], ['medium', 'Medium', '1.15em'], ['large', 'Large', '1.5em'], ['xl', 'Extra large', '1.9em']]
const SPEEDS = [0.75, 1, 1.25, 1.5, 2]

/** Subtitle appearance is a device preference; apply it through CSS variables. */
function applyCueStyle() {
  let size = 'medium', bg = 'on'
  try { size = localStorage.getItem('marquee.cue.size') || size; bg = localStorage.getItem('marquee.cue.bg') || bg } catch {}
  const entry = CUE_SIZES.find(([k]) => k === size) ?? CUE_SIZES[1]
  document.documentElement.style.setProperty('--cue-size', entry[2])
  document.documentElement.style.setProperty('--cue-bg', bg === 'off' ? 'transparent' : 'rgba(0,0,0,.6)')
  return { size: entry, bg }
}
applyCueStyle()

/** "Today", "Yesterday", "3 days ago", then a short date. */
function fmtArrived(ms) {
  const days = Math.floor((Date.now() - ms) / 86_400_000)
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days < 14) return `${days} days ago`
  const d = new Date(ms)
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return d.toLocaleDateString(undefined, sameYear ? { day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short', year: 'numeric' })
}

function rail(title, items, opts) {
  if (items.length === 0) return null
  const row = document.createElement('section')
  row.className = 'row'
  row.innerHTML = `<h2>${esc(title)}</h2><div class="rail"></div>`
  row.querySelector('.rail').append(...items.map((i) => card(i, opts)))
  return row
}

// ------------------------------------------------------------------- views

const view = $('view')

async function home() {
  const [movies, series, cont, recent, myList] = await Promise.all([
    api('/api/catalog?type=movie'),
    api('/api/catalog?type=series'),
    api('/api/continue').catch(() => []),
    api('/api/recent').catch(() => []),
    api('/api/list').catch(() => []),
  ])

  const films = movies.filter((m) => m.type === 'movie')
  const collections = movies.filter((m) => m.type === 'collection')

  view.replaceChildren()

  // Featured: something with real artwork, chosen fresh each visit.
  const withArt = films.filter((f) => f.poster && !f.poster.startsWith('/api/thumb'))
  const pick = (withArt.length ? withArt : films)[Math.floor(Math.random() * Math.max(1, (withArt.length ? withArt : films).length))]

  if (pick) {
    const meta = await api(`/api/meta/${pick.type}/${encodeURIComponent(pick.id)}`).catch(() => pick)
    const hero = document.createElement('section')
    hero.className = 'hero'
    if (meta.background) hero.style.backgroundImage = `url("${meta.background}")`
    const line = [meta.rating ? `★ ${meta.rating.toFixed(1)}` : null, meta.year, meta.genres?.slice(0, 3).join(' · '), fmtRuntime(meta.runtime)].filter(Boolean).join('  ·  ')
    hero.innerHTML = `
      <div class="hero-body">
        <h1>${esc(meta.name)}</h1>
        <div class="meta-line">${esc(line)}</div>
        <p>${esc(meta.description ?? '')}</p>
        <div class="actions">
          <button class="btn primary" id="hero-play">${ICON.play} Play</button>
          <a class="btn" href="#/title/${meta.type}/${encodeURIComponent(meta.id)}">More info</a>
        </div>
      </div>`
    view.append(hero)
    hero.querySelector('#hero-play').addEventListener('click', () => playWork(meta))
  } else {
    view.innerHTML = `<div class="empty">Nothing indexed yet. Add a library to <code>marquee.config.json</code> and <code>POST /api/scan</code>.</div>`
    return
  }

  const continueItems = cont.map((c) => ({
    ...c,
    id: c.type === 'series' ? c.seriesId : c.id,
    _resume: c,
  }))
  const contRail = rail('Continue Watching', continueItems, { wide: true })
  if (contRail) {
    // Cards in this rail resume directly rather than opening the detail page.
    contRail.querySelectorAll('.card').forEach((el, i) => {
      const r = cont[i]
      if (!r.next) {
        el.querySelector('.poster').insertAdjacentHTML(
          'beforeend',
          `<span class="progress-bar"><i style="width:${Math.round((r.position / (r.duration || 1)) * 100)}%"></i></span>`,
        )
      } else {
        el.querySelector('.poster').insertAdjacentHTML('beforeend', '<span class="badge">Up next</span>')
      }
      el.addEventListener('click', (e) => {
        e.preventDefault()
        resume(r)
      })
    })
    view.append(contRail)
  }

  // New arrivals: one card per work, captioned with when it landed on the
  // drive and, for a show, how many episodes came together.
  const arrivals = recent.map((r) => {
    const when = fmtArrived(r.arrived)
    const what = r.type === 'series'
      ? `${r.episodes > 1 ? `${r.episodes} episodes` : 'New episode'}${r.season ? ` · S${r.season}` : ''}`
      : r.year
    return { ...r, subtitle: [what, when].filter(Boolean).join(' · ') }
  })

  const shuffled = [...films].sort(() => Math.random() - 0.5)
  for (const row of [
    rail('My List', myList),
    rail('New Arrivals', arrivals),
    rail('Movies', shuffled.slice(0, 24)),
    rail('TV Shows', series.slice(0, 24)),
    rail('Collections', collections),
  ]) {
    if (row) view.append(row)
  }
}

const SORTS = [
  ['title', 'Title'],
  ['added', 'Recently added'],
  ['rating', 'Rating'],
  ['year', 'Year'],
]
const sortKey = (name) => name.replace(/^(the|a|an)\s+/i, '').toLowerCase()

/**
 * Browse: the whole catalogue for a type, sorted and filtered in the browser
 * (a thousand cards is nothing), with the state in the hash so Back returns
 * to the same view. Controls are plain buttons that cycle or toggle, which a
 * remote handles as well as a mouse; no native selects, which TVs render
 * badly.
 */
async function browse(type, params) {
  const search = params.get('q') ?? ''
  const state = {
    sort: SORTS.some(([k]) => k === params.get('sort')) ? params.get('sort') : 'title',
    genre: params.get('genre') ?? '',
    unwatched: params.get('unwatched') === '1',
  }
  const q = new URLSearchParams({ type })
  if (search) q.set('search', search)
  const all = await api(`/api/catalog?${q}`)

  const genres = [...new Set(all.flatMap((i) => i.genres ?? []))].sort()
  const setState = (patch) => {
    const p = new URLSearchParams()
    if (search) p.set('q', search)
    const next = { ...state, ...patch }
    if (next.sort !== 'title') p.set('sort', next.sort)
    if (next.genre) p.set('genre', next.genre)
    if (next.unwatched) p.set('unwatched', '1')
    const qs = p.toString()
    location.hash = `#/${type === 'series' ? 'tv' : 'movies'}${qs ? '?' + qs : ''}`
  }

  let items = all.filter((i) => (!state.genre || i.genres?.includes(state.genre)) && (!state.unwatched || !i.watched))
  items.sort((a, b) => {
    switch (state.sort) {
      case 'added': return (b.added ?? 0) - (a.added ?? 0) || sortKey(a.name).localeCompare(sortKey(b.name))
      case 'rating': return (b.rating ?? -1) - (a.rating ?? -1) || sortKey(a.name).localeCompare(sortKey(b.name))
      case 'year': return (b.year ?? 0) - (a.year ?? 0) || sortKey(a.name).localeCompare(sortKey(b.name))
      default: return sortKey(a.name).localeCompare(sortKey(b.name))
    }
  })

  view.replaceChildren()
  const bar = document.createElement('div')
  bar.className = 'browse-bar'
  const sortIx = SORTS.findIndex(([k]) => k === state.sort)
  bar.innerHTML = `
    <button class="chip" id="b-sort">Sort: ${SORTS[sortIx][1]}</button>
    <button class="chip" id="b-genre">${state.genre ? 'Genre: ' + esc(state.genre) : 'All genres'}</button>
    <button class="chip" id="b-unwatched" aria-pressed="${state.unwatched}">Unwatched</button>
    <span class="count">${items.length} ${type === 'series' ? 'shows' : 'titles'}</span>`
  bar.querySelector('#b-sort').addEventListener('click', () => setState({ sort: SORTS[(sortIx + 1) % SORTS.length][0] }))
  bar.querySelector('#b-unwatched').addEventListener('click', () => setState({ unwatched: !state.unwatched }))
  bar.querySelector('#b-genre').addEventListener('click', (e) => genreMenu(e.currentTarget, genres, state.genre, (g) => setState({ genre: g })))
  view.append(bar)

  if (items.length === 0) {
    view.insertAdjacentHTML('beforeend', `<div class="empty">${search ? `Nothing matching “${esc(search)}”.` : 'Nothing here.'}</div>`)
    return
  }

  const grid = document.createElement('div')
  grid.className = 'grid tight'
  const cards = items.map((i) => card(i))
  grid.append(...cards)

  // A–Z: only when sorted by title, only letters that exist. Each jumps to
  // and focuses the first card of that letter, so it works from a remote.
  if (state.sort === 'title') {
    const az = document.createElement('div')
    az.className = 'az'
    const firstOf = new Map()
    items.forEach((i, ix) => { const c = sortKey(i.name)[0]; const letter = /[a-z]/.test(c ?? '') ? c.toUpperCase() : '#'; if (!firstOf.has(letter)) firstOf.set(letter, ix) })
    for (const letter of ['#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ']) {
      if (!firstOf.has(letter)) continue
      const b = document.createElement('button')
      b.textContent = letter
      b.addEventListener('click', () => { const el = cards[firstOf.get(letter)]; el.focus({ preventScroll: true }); reveal(el) })
      az.append(b)
    }
    view.append(az)
  }
  view.append(grid)
}

/** A small list of genres to pick from, anchored under the genre button. */
function genreMenu(anchor, genres, current, onPick) {
  document.querySelector('.genre-menu')?.remove()
  const menu = document.createElement('div')
  menu.className = 'genre-menu'
  for (const g of ['', ...genres]) {
    const b = document.createElement('button')
    b.textContent = g || 'All genres'
    b.ariaChecked = String(g === current)
    b.addEventListener('click', () => { menu.remove(); onPick(g) })
    menu.append(b)
  }
  anchor.insertAdjacentElement('afterend', menu)
  menu.querySelector('[aria-checked="true"]')?.focus()
  const close = (e) => { if (!menu.contains(e.target) && e.target !== anchor) { menu.remove(); document.removeEventListener('click', close) } }
  setTimeout(() => document.addEventListener('click', close), 0)
  menu.addEventListener('keydown', (e) => { if (e.keyCode === 461 || e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); menu.remove(); anchor.focus() } })
}

async function detail(type, id) {
  view.innerHTML = '<div class="empty">Loading…</div>'
  const meta = await api(`/api/meta/${type}/${encodeURIComponent(id)}`)

  const hero = document.createElement('section')
  hero.className = 'detail-hero'
  if (meta.background) hero.style.backgroundImage = `url("${meta.background}")`

  const line = [
    meta.rating ? `<span class="rating">★ ${meta.rating.toFixed(1)}</span>` : '',
    meta.certification ? `<span class="cert">${esc(meta.certification)}</span>` : '',
    ...[meta.year, fmtRuntime(meta.runtime), meta.genres?.join(', ')].filter(Boolean).map((l) => `<span>${esc(l)}</span>`),
  ].filter(Boolean)
  const crewLabel = meta.type === 'series' ? 'Created by' : 'Directed by'

  hero.innerHTML = `
    <a class="back" href="#/"><svg viewBox="0 0 24 24"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>Back</a>
    <div class="detail-body">
      ${meta.poster ? `<div class="detail-poster"><img src="${esc(meta.poster)}" alt=""></div>` : ''}
      <div class="detail-text">
        <h1>${esc(meta.name)}</h1>
        ${meta.tagline ? `<p class="tagline">${esc(meta.tagline)}</p>` : ''}
        <div class="meta-line">${line.join('')}</div>
        <p class="overview">${esc(meta.description ?? '')}</p>
        ${meta.crew?.length ? `<p class="crew"><span>${crewLabel}</span> ${esc(meta.crew.join(', '))}</p>` : ''}
        <div class="actions" id="d-actions"></div>
        <div class="versions" id="d-versions" style="margin-top:14px"></div>
      </div>
    </div>`

  view.replaceChildren(hero)
  hero.querySelector('.back').addEventListener('click', (e) => {
    e.preventDefault()
    if (history.length > 1) history.back()
    else location.hash = '#/'
  })
  const actions = hero.querySelector('#d-actions')
  if (meta.cast?.length) view.append(castRow(meta.cast))
  const alike = rail('More like this', meta.similar ?? [])
  if (alike) { alike.classList.add('alike'); view.append(alike) }

  if (meta.type === 'collection') {
    const section = document.createElement('section')
    section.className = 'section'
    section.innerHTML = `<h2>${meta.items.length} films</h2><div class="grid tight"></div>`
    section.querySelector('.grid').append(...meta.items.map((i) => card(i)))
    view.append(section)
    return
  }

  if (meta.type === 'series') {
    renderSeries(meta, actions)
    return
  }

  // Movie: Play / Resume, plus version choice.
  const streams = await api(streamsUrl('movie', meta.id))
  await renderPlayActions(meta, streams, actions, hero.querySelector('#d-versions'))
}

async function renderPlayActions(meta, streams, actions, versionsEl, sub) {
  if (streams.length === 0) {
    actions.innerHTML = '<span class="chip">No playable file</span>'
    return
  }

  let chosen = streams[0]
  const progress = await api(`/api/progress/${chosen.mediaId}`).catch(() => ({ position: 0 }))
  const canResume = progress.position > 30 && (!chosen.duration || progress.position < chosen.duration * 0.95)

  actions.innerHTML = ''
  const playBtn = document.createElement('button')
  playBtn.className = 'btn primary'
  playBtn.innerHTML = canResume
    ? `${ICON.play} Resume · ${fmtTime(progress.position)}`
    : `${ICON.play} Play`
  playBtn.addEventListener('click', () =>
    player.open(chosen, meta, { startAt: canResume ? progress.position : 0, subtitle: sub, streams }),
  )
  actions.append(playBtn)

  if (canResume) {
    const restart = document.createElement('button')
    restart.className = 'btn'
    restart.textContent = 'Start over'
    restart.addEventListener('click', () => player.open(chosen, meta, { startAt: 0, subtitle: sub, streams }))
    actions.append(restart)
  }
  actions.append(...markButtons(meta))

  if (versionsEl && streams.length > 1) {
    versionsEl.innerHTML = `<span>${streams.length} versions:</span>`
    for (const s of streams) {
      const chip = document.createElement('button')
      chip.className = 'chip'
      chip.textContent = s.title
      chip.ariaSelected = String(s === chosen)
      chip.addEventListener('click', () => {
        chosen = s
        versionsEl.querySelectorAll('.chip').forEach((c) => (c.ariaSelected = String(c === chip)))
      })
      versionsEl.append(chip)
    }
  }
}

/** "Watched" and "My List" toggles for a film or show; they re-render the page on change. */
function markButtons(meta) {
  const watched = document.createElement('button')
  watched.className = 'btn'
  watched.innerHTML = meta.watched ? '✓ Watched' : 'Mark as watched'
  watched.title = meta.watched ? 'Mark as unwatched' : 'Mark as watched'
  watched.addEventListener('click', async () => {
    watched.disabled = true
    await apiStrict(`/api/watched/${encodeURIComponent(meta.id)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ watched: !meta.watched }) }).catch(() => {})
    route()
  })
  const list = document.createElement('button')
  list.className = 'btn'
  list.innerHTML = meta.inList ? '✓ In My List' : '+ My List'
  list.addEventListener('click', async () => {
    list.disabled = true
    await apiStrict(`/api/list/${encodeURIComponent(meta.id)}`, { method: meta.inList ? 'DELETE' : 'PUT' }).catch(() => {})
    route()
  })
  return [watched, list]
}

function renderSeries(meta, actions) {
  const videos = meta.videos ?? []
  const seasons = [...new Set(videos.map((v) => v.season))].sort((a, b) => a - b)

  // Play button: the episode the server says is next -- one left part-way,
  // else the one after the last finished, else the first unwatched.
  actions.innerHTML = ''
  const playBtn = document.createElement('button')
  playBtn.className = 'btn primary'
  const up = meta.nextUp
  const target = (up && videos.find((v) => v.id === up.id)) ?? videos[0]
  const tag = up ? `S${up.season}E${up.episode}` : ''
  playBtn.innerHTML = up?.reason === 'resume'
    ? `${ICON.play} Resume ${tag} · ${fmtTime(up.position)}`
    : up?.reason === 'next' ? `${ICON.play} Play next · ${tag}` : `${ICON.play} Play${tag ? ' ' + tag : ''}`
  playBtn.addEventListener('click', () => target && playEpisode(meta, target))
  actions.append(playBtn, ...markButtons(meta))

  const section = document.createElement('section')
  section.className = 'section'
  section.innerHTML = `<h2>Episodes</h2><div class="season-picker"></div><div class="episodes"></div>`
  view.append(section)

  const picker = section.querySelector('.season-picker')
  const list = section.querySelector('.episodes')

  const seasonInfo = (n) => (meta.seasons ?? []).find((s) => s.season === n)
  const blurb = document.createElement('p')
  blurb.className = 'season-blurb'
  section.insertBefore(blurb, list)

  function showSeason(season) {
    picker.querySelectorAll('.chip').forEach((c) => (c.ariaSelected = String(Number(c.dataset.s) === season)))
    const info = seasonInfo(season)
    blurb.textContent = info?.overview ?? ''
    blurb.hidden = !info?.overview
    list.replaceChildren()
    for (const v of videos.filter((v) => v.season === season)) {
      const row = document.createElement('button')
      row.className = 'episode'
      const mediaId = v.id.match(/\d+$/)?.[0]
      if (v.watched) row.classList.add('watched')
      const when = v.airDate ? new Date(v.airDate).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : ''
      row.innerHTML = `
        <span class="num">${v.watched ? '✓' : v.episode}</span>
        <span class="thumb">${v.still ? `<img alt="" src="${esc(v.still)}">` : ''}${ICON.play}${v.progress ? `<span class="progress-bar"><i style="width:${Math.round(v.progress * 100)}%"></i></span>` : ''}</span>
        <span class="ep-text"><h4>${esc(v.title)}</h4><span class="sub">S${pad(v.season)}E${pad(v.episode)}${when ? ' · ' + esc(when) : ''}${v.watched ? ' · Watched' : ''}</span>${v.overview ? `<p class="overview">${esc(v.overview)}</p>` : ''}</span>
        <span class="dur"></span>`
      // Without a TMDb still, a frame from the file is fetched lazily once the
      // stream endpoint has told us the media id.
      row.addEventListener('click', () => playEpisode(meta, v))
      list.append(row)
      hydrateEpisode(row, v)
    }
  }

  if (seasons.length > 1) {
    for (const s of seasons) {
      const chip = document.createElement('button')
      chip.className = 'chip'
      chip.dataset.s = s
      const info = seasonInfo(s)
      chip.textContent = info?.name ? `${info.name}` : `Season ${s}`
      if (info?.name) chip.title = `Season ${s}`
      chip.addEventListener('click', () => showSeason(s))
      picker.append(chip)
    }
  } else {
    picker.remove()
  }

  showSeason(seasons[0] ?? 1)
}

const episodeStreamCache = new Map()

async function episodeStreams(video) {
  if (!episodeStreamCache.has(video.id)) {
    episodeStreamCache.set(video.id, api(streamsUrl('series', video.id)))
  }
  return episodeStreamCache.get(video.id)
}

async function hydrateEpisode(row, video) {
  const streams = await episodeStreams(video).catch(() => [])
  const best = streams[0]
  if (!best) return
  const thumb = row.querySelector('.thumb')
  if (!thumb.querySelector('img')) {
    const img = new Image()
    img.alt = ''
    img.loading = 'lazy'
    img.src = `/api/thumb/${best.mediaId}`
    thumb.prepend(img)
  }
  if (best.duration) row.querySelector('.dur').textContent = fmtRuntime(best.duration)

  const progress = await api(`/api/progress/${best.mediaId}`).catch(() => null)
  if (progress?.position > 30 && best.duration) {
    thumb.insertAdjacentHTML(
      'beforeend',
      `<span class="progress-bar"><i style="width:${Math.round((progress.position / best.duration) * 100)}%"></i></span>`,
    )
  }
}

async function playEpisode(seriesMeta, video) {
  const streams = await episodeStreams(video)
  if (!streams.length) return
  const progress = await api(`/api/progress/${streams[0].mediaId}`).catch(() => ({ position: 0 }))
  const startAt = progress.position > 30 && progress.position < (streams[0].duration ?? Infinity) * 0.95 ? progress.position : 0

  const idx = seriesMeta.videos.findIndex((v) => v.id === video.id)
  const next = seriesMeta.videos[idx + 1]

  player.open(streams[0], seriesMeta, {
    startAt,
    streams,
    subtitle: `S${pad(video.season)}E${pad(video.episode)} · ${video.title}`,
    next: next ? { label: `S${pad(next.season)}E${pad(next.episode)} · ${next.title}`, play: () => playEpisode(seriesMeta, next) } : null,
  })
}

async function playWork(meta) {
  if (meta.type === 'series') {
    const full = await api(`/api/meta/series/${encodeURIComponent(meta.id)}`)
    const target = (full.nextUp && full.videos.find((v) => v.id === full.nextUp.id)) ?? full.videos[0]
    return playEpisode(full, target)
  }
  const streams = await api(streamsUrl('movie', meta.id))
  if (streams.length) player.open(streams[0], meta, { streams })
}

async function resume(entry) {
  if (entry.type === 'series' && entry.seriesId) {
    // Through the episode path, so the next episode queues up after this one.
    const full = await api(`/api/meta/series/${encodeURIComponent(entry.seriesId)}`).catch(() => null)
    const video = full?.videos?.find((v) => v.id === entry.id)
    if (full && video) return playEpisode(full, video)
  }
  const type = entry.type === 'series' ? 'series' : 'movie'
  const streams = await api(streamsUrl(type, entry.id))
  const stream = streams.find((s) => s.mediaId === entry.mediaId) ?? streams[0]
  if (!stream) return
  player.open(stream, { name: entry.name, type }, { startAt: entry.position, streams, subtitle: entry.subtitle })
}

// ------------------------------------------------------------------ player

class Player {
  constructor() {
    this.root = $('player')
    this.video = $('video')
    this.stream = null
    this.offset = 0 // absolute time at video.currentTime === 0 (transcode seeking)
    this.saveTimer = 0
    this.idleTimer = 0
    this.lastSaved = 0

    this.bind()
  }

  // ---- lifecycle

  open(stream, meta, { startAt = 0, subtitle = '', streams = [], next = null, onClose = null } = {}) {
    // One history entry per sitting, however many items play in it: a queue
    // that pushed one each would need as many Backs to get out of.
    const alreadyOpen = this.root.classList.contains('open')
    this.closed = false
    this.onClose = onClose
    this.baseStream = stream
    this.meta = meta
    this.stream = this.preferredAudio(stream, meta)
    this.streams = streams
    this.next = next
    this.activeTrack = -1
    this.sync = { offset: 0, rate: 1 }
    this.syncBase = { offset: 0, rate: 1 }

    $('p-title').textContent = meta.name
    $('p-subtitle').textContent = subtitle
    $('p-next').hidden = !next
    $('p-nextup').classList.remove('show')
    $('p-nextup-title').textContent = next?.label ?? ''
    $('p-nextup-img').hidden = !next?.image
    if (next?.image) $('p-nextup-img').src = next.image
    else $('p-nextup-img').removeAttribute('src')

    this.root.classList.add('open')
    document.documentElement.classList.add('playing')
    document.body.style.overflow = 'hidden'
    if (!alreadyOpen) history.pushState({ player: true }, '')

    this.video.playbackRate = 1
    this.renderChapters()
    this.loadTrickplay()
    this.load(startAt)
    this.wake()
    this.root.focus()
  }

  close() {
    clearTimeout(this.seekTimer)
    clearTimeout(this.trickTimer)
    this.trick = null
    this.hidePreview()
    this.save(true)
    // Emptying the element resets its clock to zero and fires pause and
    // timeupdate; a save from those would record the last stream's start.
    this.closed = true
    this.pendingSeek = null
    this.clearTracks()
    this.video.pause()
    this.video.removeAttribute('src')
    this.video.load()
    this.root.classList.remove('open', 'buffering')
    document.documentElement.classList.remove('playing')
    document.body.style.overflow = ''
    $('p-menu').classList.remove('open')
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
    const after = this.onClose
    this.onClose = null
    after?.()
  }

  /** (Re)open the source at an absolute time. */
  load(at) {
    clearTimeout(this.seekTimer)
    const seekable = this.stream.seekable
    const token = (this.loadToken = (this.loadToken ?? 0) + 1)
    this.root.classList.add('buffering')

    const open = (from) => {
      if (token !== this.loadToken) return // superseded by a newer load
      this.pendingSeek = null
      this.offset = seekable ? 0 : from
      // Old tracks go before the source changes, or their cues stay drawn.
      this.clearTracks()
      // ffmpeg shifts a piped stream's timestamps so none are negative, which
      // leaves the first frame's presentation stamp one reorder delay past
      // zero. The TV's clock starts at zero, so every cue would land early by
      // that delay. The server reads the real first stamp off the bytes it
      // sends; ask for it once the picture is up and fold it into the offset.
      const sid = IS_TV && !seekable ? Math.random().toString(36).slice(2, 12) : null
      const join = this.stream.url.includes('?') ? '&' : '?'
      // A hair past the keyframe, so ffmpeg's "last keyframe at or before"
      // lands on it rather than the one before through rounding.
      const params = [from > 0 ? `t=${(from + 0.01).toFixed(3)}` : '', sid ? `sid=${sid}` : ''].filter(Boolean)
      this.video.src = seekable ? this.stream.url : `${this.stream.url}${params.length ? join + params.join('&') : ''}`
      this.setupTracks()
      if (sid) {
        const ask = (n) => api(`/api/streamstart/${sid}`).then((r) => {
          if (token !== this.loadToken) return
          if (typeof r?.pts === 'number') { if (r.pts >= 0 && r.pts < 1) { this.offset = from - r.pts; this.applySync() } }
          else if (n < 6) setTimeout(() => ask(n + 1), 500)
        }).catch(() => {})
        this.video.addEventListener('loadeddata', () => ask(0), { once: true })
      }
      this.video.play().catch(() => {})
      if (seekable && at > 0) {
        this.video.addEventListener('loadedmetadata', () => (this.video.currentTime = at), { once: true })
      }
    }

    if (seekable || !(at > 0) || !this.stream.mediaId) return open(at)
    // A stream copy can only start at a keyframe, which may sit several
    // seconds before `at`. Ask where it will really start, so that the offset
    // -- and with it every subtitle cue -- is exact rather than a guess.
    api(`/api/seekpoint/${this.stream.mediaId}?t=${at}`)
      .then((r) => open(typeof r.t === 'number' ? r.t : at))
      .catch(() => open(at))
  }

  switchStream(stream) {
    const t = this.time()
    this.baseStream = stream.baseStream ?? stream
    this.stream = stream
    this.load(t)
  }

  // ---- audio tracks

  /** The track currently in play, by ordinal; the default one when none was chosen. */
  audioIx() {
    if (this.stream?.audioIx !== undefined) return this.stream.audioIx
    const base = this.baseStream ?? this.stream
    return base?.audio?.find((t) => t.default)?.ix ?? 0
  }

  /**
   * A copy of `stream` that plays audio track `ix`. Anything but the default
   * track has to go through the transcode route (a browser cannot switch the
   * native tracks of a file it plays direct), so such a stream is never
   * seekable in place.
   */
  withAudio(stream, ix) {
    const base = stream.baseStream ?? stream
    const def = base.audio?.find((t) => t.default)?.ix ?? 0
    if (!base.trackUrl || ix === def) return base
    const join = base.trackUrl.endsWith('?') ? '' : '&'
    return { ...base, url: `${base.trackUrl}${join}a=${ix}`, seekable: false, audioIx: ix, baseStream: base }
  }

  selectAudio(track) {
    const base = this.baseStream ?? this.stream
    // Remembered per title, so an anime picked in Japanese stays in Japanese
    // next episode, next season, next device.
    if (!this.meta?.private) try { localStorage.setItem(`marquee.audio:${this.meta?.name ?? ''}`, track.lang ?? String(track.ix)) } catch {}
    this.switchStream(this.withAudio(base, track.ix))
    this.toast(`Audio: ${track.label}`)
  }

  /** Apply a remembered language choice to a freshly opened stream. */
  preferredAudio(stream, meta) {
    if (!stream.audio || stream.audio.length < 2) return stream
    let want = null
    try { want = localStorage.getItem(`marquee.audio:${meta?.name ?? ''}`) } catch {}
    if (!want) return stream
    const track = stream.audio.find((t) => t.lang === want) ?? stream.audio.find((t) => String(t.ix) === want)
    return track ? this.withAudio(stream, track.ix) : stream
  }

  // ---- time model

  duration() {
    const d = this.stream?.duration
    if (d) return d
    return Number.isFinite(this.video.duration) ? this.video.duration : 0
  }

  time() {
    if (this.pendingSeek !== null && this.pendingSeek !== undefined) return this.pendingSeek
    return this.offset + (this.video.currentTime || 0)
  }

  seek(to) {
    const dur = this.duration()
    to = Math.max(0, dur ? Math.min(to, dur - 0.5) : to)
    const direction = to > this.time() ? 'fwd' : 'rew'
    if (this.stream.seekable) {
      this.video.currentTime = to
    } else {
      // Reopening the stream spawns a new ffmpeg, so a held remote key that
      // auto-repeats must not do it forty times. The scrubber tracks the
      // target immediately; the stream reopens once the key goes quiet.
      this.pendingSeek = to
      clearTimeout(this.seekTimer)
      this.seekTimer = setTimeout(() => this.load(to), 350)
    }
    this.render()
    this.flash(direction)
    // Where the seek will land, shown for a moment above the scrubber.
    this.showPreview(to)
    clearTimeout(this.previewTimer)
    this.previewTimer = setTimeout(() => this.hidePreview(), 1800)
  }

  // ---- chapters and scrub thumbnails

  chapterSkip(dir) {
    const list = this.stream?.chapters
    if (!list?.length) { this.skip(dir * 60); return }
    const t = this.time()
    const target = dir > 0
      ? list.find((c) => c.start > t + 1)
      : [...list].reverse().find((c) => c.start < t - 3)
    this.seek(target ? target.start : dir > 0 ? this.duration() - 0.5 : 0)
    if (target?.title) this.toast(target.title)
  }

  renderChapters() {
    const marks = $('p-marks')
    marks.innerHTML = ''
    const dur = this.duration()
    if (!dur) return
    for (const c of this.stream?.chapters ?? []) {
      if (c.start <= 0) continue
      marks.insertAdjacentHTML('beforeend', `<i style="left:${(c.start / dur) * 100}%"></i>`)
    }
  }

  /** Fetch the thumbnail manifest; while the server is still building it, ask again later. */
  loadTrickplay() {
    clearTimeout(this.trickTimer)
    this.trick = null
    const mediaId = this.stream?.mediaId
    if (!mediaId) return
    const attempt = (n) => {
      fetch(`/api/trick/${mediaId}`).then(async (r) => {
        if (r.status === 202) { if (n < 12) this.trickTimer = setTimeout(() => attempt(n + 1), 10_000); return }
        if (!r.ok) return
        const m = await r.json()
        if (this.stream?.mediaId === mediaId) this.trick = { ...m, mediaId }
      }).catch(() => {})
    }
    attempt(0)
  }

  showPreview(t) {
    const box = $('p-preview')
    const dur = this.duration()
    if (!this.trick || !dur) { box.hidden = true; return }
    const m = this.trick
    const ix = Math.max(0, Math.min(m.count - 1, Math.floor(t / m.interval)))
    const per = m.cols * m.rows
    const sheet = Math.floor(ix / per)
    const cell = ix % per
    const frame = box.querySelector('.frame')
    frame.style.width = `${m.width}px`
    frame.style.height = `${m.height}px`
    frame.style.backgroundImage = `url("/api/trick/${m.mediaId}/${sheet}")`
    frame.style.backgroundPosition = `-${(cell % m.cols) * m.width}px -${Math.floor(cell / m.cols) * m.height}px`
    const chapter = this.stream?.chapters?.find((c) => t >= c.start && t < c.end)
    box.querySelector('.label').textContent = chapter?.title ? `${fmtTime(t)} · ${chapter.title}` : fmtTime(t)
    // Keep it inside the scrubber: centre on the knob, clamp at the edges.
    const scrub = $('scrub').getBoundingClientRect()
    const half = (m.width + 4) / 2
    const x = Math.max(half, Math.min(scrub.width - half, (t / dur) * scrub.width))
    box.style.left = `${x}px`
    box.hidden = false
  }

  hidePreview() {
    $('p-preview').hidden = true
  }

  skip(delta) {
    this.seek(this.time() + delta)
  }

  // ---- controls

  togglePlay() {
    if (this.video.paused) {
      this.video.play().catch(() => {})
      this.flash('play')
    } else {
      this.video.pause()
      this.flash('pause')
    }
  }

  setVolume(v) {
    this.video.volume = Math.min(1, Math.max(0, v))
    this.video.muted = this.video.volume === 0
    $('p-volume').value = this.video.volume
    this.renderVolume()
  }

  toggleMute() {
    this.video.muted = !this.video.muted
    this.renderVolume()
  }

  toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen()
    else this.root.requestFullscreen?.().catch(() => {})
  }

  /**
   * Remove every subtitle track. Each is disabled first: webOS's Chromium
   * keeps drawing the cues of a track that is removed while still showing,
   * on top of whatever plays next, until the app is closed.
   */
  clearTracks() {
    const tracks = this.video.textTracks
    for (let i = 0; i < tracks.length; i++) tracks[i].mode = 'disabled'
    for (const t of [...this.video.querySelectorAll('track')]) t.remove()
    this.activeTrack = -1
  }

  setupTracks() {
    this.clearTracks()
    // What the served files are based on; applySync only handles the difference.
    this.tracksOffset = this.stream.seekable ? 0 : this.offset
    let forcedIndex = -1

    ;(this.stream.subtitles ?? []).forEach((track, i) => {
      const el = document.createElement('track')
      el.kind = 'subtitles'
      el.label = track.label
      if (track.lang) el.srclang = track.lang
      // The server re-bases the cues onto this stream's start, so they parse
      // already correct; the page never has to retime a whole file (a TV
      // browser can hand over a cue list before it has finished filling it).
      el.src = this.tracksOffset > 0 ? `${track.url}${track.url.includes('?') ? '&' : '?'}o=${this.tracksOffset.toFixed(3)}` : track.url
      el.dataset.id = track.id
      // Cues only exist once the file has loaded. Re-apply any live correction
      // at that point, or a nudge made while buffering would be lost.
      el.addEventListener('load', () => {
        if (this.activeTrack === i) this.applySync()
        // Cues can still be arriving after 'load' on some engines; sweep again.
        for (const ms of [400, 1500]) setTimeout(() => { if (this.activeTrack === i) this.applySync() }, ms)
      })
      this.video.append(el)
      if (track.forced && forcedIndex < 0) forcedIndex = i
    })

    // Forced tracks go through selectTrack rather than the `default` attribute
    // so the sync baseline is established for them too.
    if (forcedIndex >= 0) this.selectTrack(forcedIndex)
    // Never disabled: with no tracks the menu offers to find some online.
    $('p-cc').disabled = false
  }

  selectTrack(index) {
    const tracks = this.video.textTracks
    // A remembered choice from another film may point past what this one has.
    if (index >= (this.stream.subtitles?.length ?? 0)) index = -1
    // Hidden, not showing: it loads, applySync retimes it, and only then does it appear.
    for (let i = 0; i < tracks.length; i++) tracks[i].mode = i === index ? 'hidden' : 'disabled'
    this.activeTrack = index
    const info = this.stream.subtitles?.[index]
    // Remembered by position (for the next episode of the same release) and
    // by language (for everything else, where positions mean nothing).
    try {
      localStorage.setItem('marquee.cc', index < 0 ? 'off' : String(index))
      localStorage.setItem('marquee.cc.lang', index < 0 ? 'off' : trackKey(info))
    } catch {}
    // The served VTT already has the saved correction baked in. That is the
    // baseline every live nudge is computed against.
    this.syncBase = { offset: info?.offset ?? 0, rate: info?.rate ?? 1 }
    this.sync = { ...this.syncBase }
    this.applySync()
  }

  // ---- subtitle timing

  /**
   * Re-time the showing track's cues in place: undo the correction the server
   * baked into this file, then apply the current one. Recomputed from each
   * cue's original times on every call, so repeated nudges never accumulate
   * rounding error.
   */
  applySync() {
    const i = this.activeTrack
    if (i < 0) return
    const track = this.video.textTracks[i]
    if (!track?.cues) return

    // Cues are never retimed while on screen: webOS keeps drawing the box of
    // a cue whose times change under it, and a cue from the wrong part of
    // the film can be left standing under the live ones. The track is hidden
    // for the pass and shown at the end -- and never shown at all until its
    // file has fully loaded, so raw file times are never displayed.
    const el = this.video.querySelectorAll('track')[i]
    if (el && el.readyState < 2) return // the load listener will call again
    if (track.mode === 'showing') track.mode = 'hidden'

    const { offset: o0, rate: r0 } = this.syncBase
    const { offset, rate } = this.sync

    // Cue times in the file are absolute. A stream opened at an offset (every
    // resume or seek on a non-seekable stream) restarts the video clock at
    // zero, so cues are shifted back by that offset. Anything that ended
    // before the offset is parked far past the end of any film: a zero-length
    // cue would be the natural choice, but webOS's Chromium shows zero-length
    // cues permanently, all of them at once.
    const shift = this.offset - (this.tracksOffset ?? 0) - deviceLead()
    for (const cue of Array.from(track.cues)) {
      if (!cue._baked) cue._baked = [cue.startTime, cue.endTime]
      const [bs, be] = cue._baked
      const start = ((bs - o0) / r0) * rate + offset - shift
      const end = ((be - o0) / r0) * rate + offset - shift
      if (end <= 0) { cue.startTime = PARKED; cue.endTime = PARKED + 1; continue }
      cue.startTime = Math.max(0, start)
      cue.endTime = Math.max(cue.startTime + 0.05, end)
    }
    if (this.activeTrack === i) track.mode = 'showing'
  }

  nudgeSync({ offset = 0, rate = 0 } = {}) {
    if (this.activeTrack < 0) {
      this.toast('Turn subtitles on first')
      return
    }
    this.setSync(this.sync.offset + offset, this.sync.rate + rate)
  }

  setSync(offset, rate) {
    this.sync = {
      offset: Math.round(offset * 1000) / 1000,
      rate: Math.min(2, Math.max(0.5, Math.round(rate * 100000) / 100000)),
    }
    this.applySync()
    this.toast(this.describeSync())
    this.refreshSyncControls()
    this.saveSync()
  }

  describeSync() {
    const { offset, rate } = this.sync
    const parts = [`Subtitles ${offset > 0 ? '+' : ''}${offset.toFixed(1)}s`]
    if (rate !== 1) parts.push(`${rate.toFixed(3)}×`)
    return parts.join(' · ')
  }

  /** Persist once nudging pauses: one request per adjustment, not per click. */
  saveSync() {
    clearTimeout(this.syncTimer)
    this.syncTimer = setTimeout(() => {
      const info = this.stream.subtitles?.[this.activeTrack]
      if (!info) return
      post(`/api/subtitle/${info.id}/sync`, { offset: this.sync.offset, rate: this.sync.rate })
      // Future loads fetch the corrected file. The cues already in memory keep
      // their old baseline, which is why syncBase is deliberately left alone.
      info.offset = this.sync.offset
      info.rate = this.sync.rate
      info.url = `/api/subtitle/${info.id}?s=${Math.round(info.offset * 1000)}_${info.rate}`
    }, 800)
  }

  toast(message) {
    const el = $('p-toast')
    el.textContent = message
    el.classList.add('show')
    clearTimeout(this.toastTimer)
    this.toastTimer = setTimeout(() => el.classList.remove('show'), 1600)
  }

  syncControls() {
    const box = document.createElement('div')
    box.className = 'sync'
    box.id = 'p-sync'
    this.fillSyncControls(box)
    return box
  }

  refreshSyncControls() {
    const box = $('p-sync')
    if (box) this.fillSyncControls(box)
  }

  fillSyncControls(box) {
    const { offset, rate } = this.sync
    // Rebuilding the panel would drop focus to nowhere; remember which button had it.
    const had = box.contains(document.activeElement) ? { ...document.activeElement.dataset } : null
    const dev = deviceLead()
    const AHEAD = (25 / 23.976).toFixed(5) // text authored at 25 fps, video is 23.976
    const BEHIND = (23.976 / 25).toFixed(5) // the reverse

    box.innerHTML = `
      <h5>Timing</h5>
      <div class="sync-row">
        <button data-o="-0.5" title="Show subtitles 0.5 s earlier">−0.5</button>
        <button data-o="-0.1" title="Show subtitles 0.1 s earlier">−0.1</button>
        <span class="val">${offset > 0 ? '+' : ''}${offset.toFixed(1)}s</span>
        <button data-o="0.1" title="Show subtitles 0.1 s later">+0.1</button>
        <button data-o="0.5" title="Show subtitles 0.5 s later">+0.5</button>
      </div>
      <h5>Speed <span class="hint">for drift that grows over time</span></h5>
      <div class="sync-row">
        <button data-r="-0.001">−</button>
        <span class="val">${rate.toFixed(3)}×</span>
        <button data-r="0.001">+</button>
        <button data-rate="${AHEAD}" title="Subtitles get further ahead as the film goes on: made for 25 fps, video is 23.976">25→23.976</button>
        <button data-rate="${BEHIND}" title="Subtitles fall further behind as the film goes on: made for 23.976 fps, video is 25">23.976→25</button>
      </div>
      <div class="sync-row">
        <button data-reset>Reset</button>
        <span class="hint">g / h nudge 0.1 s · G / H 0.5 s</span>
      </div>
      <h5>This ${IS_TV ? 'TV' : 'device'} <span class="hint">added to every title played here</span></h5>
      <div class="sync-row">
        <button data-d="-0.1" title="Subtitles 0.1 s earlier on this device, for every title">−0.1</button>
        <span class="val">${dev > 0 ? '+' : ''}${dev.toFixed(1)}s</span>
        <button data-d="0.1" title="Subtitles 0.1 s later on this device, for every title">+0.1</button>
      </div>`

    box.querySelectorAll('button').forEach((b) =>
      b.addEventListener('click', () => {
        if (b.dataset.o) this.nudgeSync({ offset: Number(b.dataset.o) })
        else if (b.dataset.d) {
          setDeviceLead(deviceLead() + Number(b.dataset.d))
          this.applySync()
          const v = deviceLead()
          this.toast(`This ${IS_TV ? 'TV' : 'device'}: subtitles ${v > 0 ? '+' : ''}${v.toFixed(1)}s`)
          this.refreshSyncControls()
        }
        else if (b.dataset.r) this.nudgeSync({ rate: Number(b.dataset.r) })
        else if (b.dataset.rate) this.setSync(this.sync.offset, Number(b.dataset.rate))
        else this.setSync(0, 1)
      }),
    )
    if (had) {
      const key = Object.keys(had)[0]
      const again = key && box.querySelector(`button[data-${key}="${had[key]}"]`)
      ;(again ?? box.querySelector('button'))?.focus()
    }
  }

  cycleTrack() {
    const tracks = this.video.textTracks
    if (!tracks.length) return
    const current = this.activeTrack
    this.selectTrack(current + 1 >= tracks.length ? -1 : current + 1)
  }

  // ---- menus

  openMenu(kind, opts = {}) {
    const menu = $('p-menu')
    if (!opts.rerender && menu.dataset.kind === kind && menu.classList.contains('open')) {
      menu.classList.remove('open')
      return
    }
    menu.dataset.kind = kind
    menu.classList.remove('wide')
    menu.innerHTML = ''

    if (kind === 'cc') {
      menu.innerHTML = '<h5>Subtitles</h5>'
      const tracks = this.video.textTracks
      const add = (label, index) => {
        const b = document.createElement('button')
        b.textContent = label
        b.ariaChecked = String(index === this.activeTrack)
        b.addEventListener('click', () => { this.selectTrack(index); menu.classList.remove('open'); $('p-cc').focus() })
        menu.append(b)
      }
      add('Off', -1)
      // A studio release can carry forty languages. Show the likely ones --
      // English, the TV's own language, whatever was chosen last -- and fold
      // the rest behind one button, so the viewer is not scrolling through
      // Lithuanian to find the SDH track.
      const subs = this.stream.subtitles ?? []
      const likely = new Set(['en', (navigator.language || 'en').slice(0, 2).toLowerCase()])
      try { const k = localStorage.getItem('marquee.cc.lang'); if (k && k !== 'off') likely.add(k.split('|')[0]) } catch {}
      const indexed = subs.map((t, i) => ({ t, i }))
      const fold = subs.length > 8 && !opts.all
      const shown = fold ? indexed.filter(({ t, i }) => likely.has((t.lang || '').toLowerCase()) || i === this.activeTrack) : indexed
      const hidden = indexed.filter((x) => !shown.includes(x))
      shown.forEach(({ t, i }) => add(t.label, i))
      if (fold && hidden.length) {
        const more = document.createElement('button')
        more.className = 'more'
        more.textContent = `More languages (${hidden.length})`
        more.addEventListener('click', () => {
          this.openMenu('cc', { rerender: true, all: true })
          const first = hidden[0] && [...menu.querySelectorAll('button')].find((b) => b.textContent === hidden[0].t.label)
          ;(first ?? menu.querySelector('button'))?.focus()
        })
        menu.append(more)
      }
      if (this.activeTrack >= 0) menu.append(this.syncControls())

      // Appearance: size cycles, background toggles; both remembered on the device.
      const look = applyCueStyle()
      const sizeBtn = document.createElement('button')
      sizeBtn.className = 'find'
      sizeBtn.textContent = `Text size: ${look.size[1]}`
      sizeBtn.addEventListener('click', () => {
        const ix = CUE_SIZES.findIndex(([k]) => k === look.size[0])
        try { localStorage.setItem('marquee.cue.size', CUE_SIZES[(ix + 1) % CUE_SIZES.length][0]) } catch {}
        applyCueStyle(); this.openMenu('cc'); this.openMenu('cc'); sizeBtn.focus()
        menu.querySelectorAll('button.find')[0]?.focus()
      })
      const bgBtn = document.createElement('button')
      bgBtn.className = 'find'
      bgBtn.textContent = `Background: ${look.bg === 'off' ? 'Off' : 'On'}`
      bgBtn.addEventListener('click', () => {
        try { localStorage.setItem('marquee.cue.bg', look.bg === 'off' ? 'on' : 'off') } catch {}
        applyCueStyle(); this.openMenu('cc'); this.openMenu('cc')
        menu.querySelectorAll('button.find')[1]?.focus()
      })
      menu.append(sizeBtn, bgBtn)

      // Never for a private file: the search would send its name to a provider.
      if (this.stream.mediaId && !this.meta?.private) {
        const find = document.createElement('button')
        find.className = 'find'
        find.textContent = this.stream.subtitles?.length ? 'Find more subtitles online…' : 'Find subtitles online…'
        find.addEventListener('click', () => this.findSubtitles(menu))
        menu.append(find)
      }
    }

    if (kind === 'quality') {
      const base = this.baseStream ?? this.stream
      if (base.audio?.length > 1) {
        menu.innerHTML = '<h5>Audio</h5>'
        for (const t of base.audio) {
          const b = document.createElement('button')
          b.textContent = t.label
          b.ariaChecked = String(t.ix === this.audioIx())
          b.addEventListener('click', () => { this.selectAudio(t); menu.classList.remove('open'); $('p-settings').focus() })
          menu.append(b)
        }
        menu.insertAdjacentHTML('beforeend', '<h5 style="margin-top:10px">Version</h5>')
      } else {
        menu.innerHTML = '<h5>Version</h5>'
      }
      for (const s of this.streams.length ? this.streams : [base]) {
        const b = document.createElement('button')
        b.textContent = s.title
        b.ariaChecked = String(s === base)
        b.addEventListener('click', () => { this.switchStream(this.withAudio(s, this.audioIx())); menu.classList.remove('open'); $('p-settings').focus() })
        menu.append(b)
      }
      const speed = document.createElement('button')
      speed.className = 'find'
      speed.textContent = `Speed: ${this.video.playbackRate}×`
      speed.addEventListener('click', () => {
        const ix = SPEEDS.indexOf(this.video.playbackRate)
        this.video.playbackRate = SPEEDS[(ix + 1) % SPEEDS.length]
        speed.textContent = `Speed: ${this.video.playbackRate}×`
        this.toast(`Speed ${this.video.playbackRate}×`)
      })
      menu.append(speed)
      if (this.stream.chapters?.length) {
        menu.insertAdjacentHTML('beforeend', '<h5 style="margin-top:10px">Chapters</h5>')
        const now = this.time()
        for (const c of this.stream.chapters) {
          const b = document.createElement('button')
          b.textContent = `${fmtTime(c.start)}  ${c.title ?? ''}`
          b.ariaChecked = String(now >= c.start && now < c.end)
          b.addEventListener('click', () => { this.seek(c.start); menu.classList.remove('open'); $('p-settings').focus() })
          menu.append(b)
        }
      }
    }

    menu.classList.add('open')
    ;(menu.querySelector('button[aria-checked="true"]') ?? menu.querySelector('button'))?.focus()
  }

  /**
   * "Find subtitles online": search the configured providers for this exact
   * file, list what came back, and on a pick download it beside the video,
   * index it and switch to it. From then on it is an ordinary sidecar.
   */
  async findSubtitles(menu) {
    const mediaId = this.stream?.mediaId
    if (!mediaId) return
    menu.classList.add('wide')
    menu.innerHTML = '<h5>Subtitles</h5><div class="menu-note">Searching…</div>'

    let results
    try {
      results = await apiStrict(`/api/subtitles/find/${mediaId}`)
    } catch (err) {
      menu.innerHTML = `<h5>Subtitles</h5><div class="menu-note err">${esc(err.message)}</div>`
      this.menuBackButton(menu)
      return
    }

    menu.innerHTML = `<h5>${results.length ? 'Subtitles found' : 'Subtitles'}</h5>`
    if (!results.length) menu.insertAdjacentHTML('beforeend', '<div class="menu-note">Nothing found for this title.</div>')

    for (const r of results.slice(0, 12)) {
      const b = document.createElement('button')
      b.className = 'result'
      const flags = [languageName(r.lang || r.language), r.hashMatch ? 'exact match for this file' : null, r.hearingImpaired ? 'SDH' : null].filter(Boolean)
      b.innerHTML = `
        <span class="r-main">${esc(flags.join(' · '))}</span>
        <span class="r-sub">${esc(r.release)}</span>
        <span class="r-meta">${r.downloads ? `${fmtCount(r.downloads)} downloads · ` : ''}${esc(r.providerName)}</span>`
      b.addEventListener('click', async () => {
        if (b.disabled) return
        b.disabled = true
        b.querySelector('.r-meta').textContent = 'Downloading…'
        try {
          const track = await apiStrict(`/api/subtitles/fetch/${mediaId}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: r.provider, id: r.id }),
          })
          this.addTrack(track)
          this.toast(`Subtitles added: ${track.label}`)
          menu.classList.remove('open', 'wide')
          $('p-cc').focus()
        } catch (err) {
          b.disabled = false
          b.querySelector('.r-meta').textContent = err.message
        }
      })
      menu.append(b)
    }
    this.menuBackButton(menu)
    menu.querySelector('button')?.focus()
  }

  menuBackButton(menu) {
    const back = document.createElement('button')
    back.className = 'find'
    back.textContent = '‹ Back'
    back.addEventListener('click', () => { menu.classList.remove('open', 'wide'); this.openMenu('cc') })
    menu.append(back)
  }

  /** A track that arrived after the stream opened: register it and switch to it. */
  addTrack(track) {
    this.stream.subtitles = [...(this.stream.subtitles ?? []), track]
    // Rebuilding the <track> list resets the selection; restore it to the new one.
    this.setupTracks()
    this.selectTrack(this.stream.subtitles.length - 1)
  }

  // ---- rendering

  render() {
    const dur = this.duration()
    const t = this.time()
    const pct = dur ? Math.min(100, (t / dur) * 100) : 0
    $('p-played').style.width = `${pct}%`
    $('p-knob').style.left = `${pct}%`
    $('p-cur').textContent = fmtTime(t)
    $('p-dur').textContent = fmtTime(dur)

    const b = this.video.buffered
    if (b.length && dur) {
      const end = this.offset + b.end(b.length - 1)
      $('p-buffered').style.width = `${Math.min(100, (end / dur) * 100)}%`
    }

    $('p-play').innerHTML = this.video.paused ? ICON.play : ICON.pause
    if (dur && !this.marksFor || this.marksFor !== `${this.stream?.mediaId}:${Math.round(dur)}`) { this.marksFor = `${this.stream?.mediaId}:${Math.round(dur)}`; this.renderChapters() }

    // Offer the next episode as the end approaches.
    if (this.next && dur && dur - t < 30 && dur - t > 0) $('p-nextup').classList.add('show')
  }

  renderVolume() {
    $('p-mute').innerHTML = this.video.muted || this.video.volume === 0 ? ICON.muted : ICON.volume
    try { localStorage.setItem('marquee.volume', String(this.video.muted ? 0 : this.video.volume)) } catch {}
  }

  flash(kind) {
    const el = $('p-flash')
    el.innerHTML = kind === 'pause' ? ICON.pause : ICON.play
    el.classList.remove('show')
    void el.offsetWidth
    el.classList.add('show')
  }

  wake() {
    this.root.classList.remove('idle')
    clearTimeout(this.idleTimer)
    if (!this.video.paused) {
      this.idleTimer = setTimeout(() => {
        // An open menu is being read or navigated; hiding it under the
        // viewer and stealing its focus would be hostile. Check again later.
        if ($('p-menu').classList.contains('open')) { this.wake(); return }
        this.root.classList.add('idle')
        if (this.root.contains(document.activeElement)) this.root.focus()
      }, 3000)
    }
  }

  save(force = false) {
    if (this.closed || !this.stream?.mediaId) return
    if (!force && this.pendingSeek !== null && this.pendingSeek !== undefined) return
    const t = this.time()
    if (!force && Math.abs(t - this.lastSaved) < 10) return
    this.lastSaved = t
    post(`/api/progress/${this.stream.mediaId}`, { position: t })
  }

  // ---- events

  bind() {
    const v = this.video

    v.addEventListener('timeupdate', () => { this.render(); this.save() })
    v.addEventListener('progress', () => this.render())
    v.addEventListener('play', () => { this.render(); this.wake() })
    v.addEventListener('pause', () => { this.render(); this.wake(); this.save(true) })
    v.addEventListener('waiting', () => this.root.classList.add('buffering'))
    v.addEventListener('playing', () => this.root.classList.remove('buffering'))
    v.addEventListener('canplay', () => this.root.classList.remove('buffering'))
    v.addEventListener('volumechange', () => this.renderVolume())
    v.addEventListener('loadedmetadata', () => {
      // Restore the viewer's last subtitle choice and volume.
      try {
        const cc = localStorage.getItem('marquee.cc')
        const want = localStorage.getItem('marquee.cc.lang')
        if (want === 'off' || cc === 'off') { /* viewer turned them off */ }
        else {
          const subs = this.stream.subtitles ?? []
          const byLang = want ? subs.findIndex((t) => trackKey(t) === want) : -1
          if (byLang >= 0) this.selectTrack(byLang)
          else if (cc !== null) this.selectTrack(Number(cc))
        }
        const vol = localStorage.getItem('marquee.volume')
        if (vol !== null) this.setVolume(Number(vol))
      } catch {}
    })
    v.addEventListener('ended', () => {
      if (this.stream?.mediaId) post(`/api/progress/${this.stream.mediaId}`, { position: 0, watched: true })
      if (this.next) this.next.play()
      else history.back() // closes through popstate, taking the player's history entry with it
    })
    v.addEventListener('error', () => {
      this.root.classList.remove('buffering')
      $('p-subtitle').textContent = 'Playback failed — try another version'
    })

    // Click on the picture toggles play; double-click toggles fullscreen.
    v.addEventListener('click', () => this.togglePlay())
    v.addEventListener('dblclick', () => this.toggleFullscreen())

    $('p-play').addEventListener('click', () => this.togglePlay())
    $('p-rew').addEventListener('click', () => this.skip(-10))
    $('p-fwd').addEventListener('click', () => this.skip(10))
    $('p-mute').addEventListener('click', () => this.toggleMute())
    $('p-volume').addEventListener('input', (e) => this.setVolume(Number(e.target.value)))
    $('p-fs').addEventListener('click', () => this.toggleFullscreen())
    $('p-back').addEventListener('click', () => history.back())
    $('p-cc').addEventListener('click', () => this.openMenu('cc'))
    $('p-settings').addEventListener('click', () => this.openMenu('quality'))
    $('p-next').addEventListener('click', () => this.next?.play())
    $('p-nextup').addEventListener('click', () => this.next?.play())

    this.root.addEventListener('mousemove', () => this.wake())
    this.root.addEventListener('touchstart', () => this.wake(), { passive: true })

    // Close the menu when clicking elsewhere in the player.
    this.root.addEventListener('click', (e) => {
      const menu = $('p-menu')
      // A button that re-rendered the menu in its own click handler is no
      // longer in the document by the time the event reaches here; that is
      // not a click outside.
      if (!document.contains(e.target)) return
      if (!menu.contains(e.target) && !e.target.closest('#p-cc, #p-settings')) menu.classList.remove('open')
    })

    this.bindScrubber()
    this.bindKeys()

    // Browser/remote Back closes the player.
    window.addEventListener('popstate', () => {
      if (this.root.classList.contains('open')) this.close()
    })
  }

  bindScrubber() {
    const scrub = $('scrub')
    const at = (e) => {
      const r = scrub.getBoundingClientRect()
      const x = (e.touches ? e.touches[0].clientX : e.clientX) - r.left
      return Math.min(1, Math.max(0, x / r.width))
    }
    let dragging = false

    scrub.addEventListener('mouseleave', () => this.hidePreview())
    scrub.addEventListener('mousemove', (e) => {
      const frac = at(e)
      const tip = $('p-tip')
      tip.style.left = `${frac * 100}%`
      tip.textContent = fmtTime(frac * this.duration())
      this.showPreview(frac * this.duration())
      if (dragging) {
        $('p-played').style.width = `${frac * 100}%`
        $('p-knob').style.left = `${frac * 100}%`
      }
    })
    scrub.addEventListener('mousedown', (e) => { dragging = true; scrub.classList.add('dragging'); e.preventDefault() })
    window.addEventListener('mouseup', (e) => {
      if (!dragging) return
      dragging = false
      scrub.classList.remove('dragging')
      this.seek(at(e) * this.duration())
    })
    scrub.addEventListener('touchend', (e) => { this.seek(at(e.changedTouches ? { clientX: e.changedTouches[0].clientX } : e) * this.duration()) })
  }

  bindKeys() {
    // webOS remote key codes, alongside their desktop equivalents.
    const WEBOS = { 415: 'play', 19: 'pause', 413: 'stop', 417: 'fwd', 412: 'rew', 461: 'back' }
    const ARROWS = { Left: 'ArrowLeft', Right: 'ArrowRight', Up: 'ArrowUp', Down: 'ArrowDown' }

    document.addEventListener('keydown', (e) => {
      if (!this.root.classList.contains('open')) return
      if (e.target.tagName === 'INPUT' && e.target.type !== 'range') return

      const key = WEBOS[e.keyCode] ?? ARROWS[e.key] ?? e.key
      const menu = $('p-menu')
      const menuOpen = menu.classList.contains('open')
      const scrub = $('scrub')
      const active = document.activeElement
      const onScrubber = active === scrub
      // "On a control" means focus sits on a button or the scrubber rather
      // than on the picture itself.
      const onControl = !!active && active !== this.root && active !== this.video && this.root.contains(active)
      this.wake()

      let handled = true
      switch (key) {
        // OK / Enter / Space on a focused button must reach the button itself;
        // toggling playback here as well would act twice.
        case ' ': case 'Spacebar': case 'Enter':
          if (onControl && !onScrubber) { handled = false; break }
          this.togglePlay(); break
        case 'k': this.togglePlay(); break
        case 'play': this.video.play(); break
        case 'pause': this.video.pause(); break
        case 'stop': history.back(); break
        case 'back': case 'Escape': case 'Esc': case 'Backspace':
          if (menuOpen) { menu.classList.remove('open'); $('p-cc').focus() }
          else history.back()
          break

        // On a TV, arrows are the only way to reach the controls, so they move
        // focus once the controls are in play. Left/right still seek from the
        // picture and from the scrubber. A desktop keyboard keeps arrows for
        // seeking and volume, since a mouse reaches the buttons.
        case 'ArrowLeft': case 'ArrowRight':
          if (menuOpen) moveFocus(key, menu)
          else if (IS_TV && onControl && !onScrubber) moveFocus(key, this.root)
          else this.skip(key === 'ArrowLeft' ? -10 : 10)
          break
        case 'ArrowDown':
          if (menuOpen) moveFocus(key, menu)
          else if (!IS_TV) this.setVolume(this.video.volume - 0.1)
          else if (!onControl || active === $('p-back')) scrub.focus()
          else if (onScrubber) $('p-play').focus()
          else moveFocus(key, this.root)
          break
        case 'ArrowUp':
          if (menuOpen) moveFocus(key, menu)
          else if (!IS_TV) this.setVolume(this.video.volume + 0.1)
          else if (!onControl) scrub.focus()
          else if (onScrubber) $('p-back').focus() // top row: the back button
          else scrub.focus()
          break

        case 'rew': case 'j': this.skip(-10); break
        case 'fwd': case 'l': this.skip(10); break
        case '+': case '=': this.setVolume(this.video.volume + 0.1); break
        case '-': case '_': this.setVolume(this.video.volume - 0.1); break
        case 'm': this.toggleMute(); break
        case 'f': this.toggleFullscreen(); break
        case 'c': this.cycleTrack(); break
        case 'n': this.next?.play(); break
        case 'g': this.nudgeSync({ offset: -0.1 }); break
        case 'h': this.nudgeSync({ offset: 0.1 }); break
        case 'G': this.nudgeSync({ offset: -0.5 }); break
        case 'H': this.nudgeSync({ offset: 0.5 }); break
        case 'Home': this.seek(0); break
        // Channel up/down on a TV remote arrive as PageUp/PageDown; . and , on a keyboard.
        case 'PageUp': case '.': case '>': this.chapterSkip(1); break
        case 'PageDown': case ',': case '<': this.chapterSkip(-1); break
        default:
          if (/^[0-9]$/.test(e.key)) this.seek((Number(e.key) / 10) * this.duration())
          else handled = false
      }
      if (handled) e.preventDefault()
    })
  }
}

const player = new Player()

// ----------------------------------------------------------------- private

/**
 * The private library: a locked section behind a four-digit PIN.
 *
 * The lock itself is the server's (vault/routes.ts): until the PIN has been
 * entered it will not list, describe, thumbnail or stream anything in there,
 * so nothing on this page is "hidden", it simply is not here yet. Leaving the
 * section locks it again, as does the TV app going to the background.
 *
 * Inside, files are shown as they sit on disk: one tile per folder, one per
 * video, no metadata lookups. A folder plays through from wherever it is
 * started, each video queueing the next.
 */
let pinPad = null // the PIN screen on show, if any: typed digits go to it
let inVault = false
let lastVaultPlayed = null

async function readVaultState() {
  const state = await api('/api/vault/state').catch(() => ({ configured: false }))
  $('vault-link').hidden = !state.configured
  return state
}

function lockVault() {
  return post('/api/vault/lock', {})
}

/**
 * The PIN screen, in one of three modes: 'unlock', 'choose' (first run) and
 * 'change'. Four digits commit a step without an OK key, since on a TV every
 * extra press is a trip across the pad. Digits come from the on-screen pad
 * or straight from a keyboard or the remote's number keys.
 */
function pinScreen(mode, state = {}) {
  const STEPS = {
    unlock: ['Enter your PIN'],
    choose: ['Choose a 4-digit PIN', 'Enter it again to confirm'],
    change: ['Enter your current PIN', 'Choose a new 4-digit PIN', 'Enter the new PIN again'],
  }[mode]

  view.innerHTML = `
    <section class="pin">
      <div class="glyph">${ICON.lock}</div>
      <h1 id="pin-title"></h1>
      <div class="pin-dots" id="pin-dots"><i></i><i></i><i></i><i></i></div>
      <p class="pin-note" id="pin-note"></p>
      <div class="pin-pad" id="pin-pad">
        ${[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `<button data-d="${n}">${n}</button>`).join('')}
        <button data-d="back" aria-label="Delete">⌫</button><button data-d="0">0</button><span></span>
      </div>
    </section>`

  const el = view.querySelector('.pin')
  const dots = $('pin-dots')
  const note = $('pin-note')
  const got = []
  let entry = ''
  let busy = false
  let blockedUntil = 0
  let ticker = 0

  const say = (text, err = false) => { note.textContent = text; note.classList.toggle('err', err) }
  const draw = () => {
    $('pin-title').textContent = STEPS[got.length]
    ;[...dots.children].forEach((d, i) => d.classList.toggle('on', i < entry.length))
  }
  const refuse = (text) => {
    entry = ''
    draw()
    dots.classList.remove('bad')
    void dots.offsetWidth // restart the shake
    dots.classList.add('bad')
    say(text, true)
  }
  /** Too many wrong tries: count the wait down where the viewer can see it. */
  const block = (seconds) => {
    blockedUntil = Date.now() + seconds * 1000
    clearInterval(ticker)
    const tick = () => {
      if (!el.isConnected) return clearInterval(ticker)
      const left = Math.ceil((blockedUntil - Date.now()) / 1000)
      if (left <= 0) { clearInterval(ticker); say(''); return }
      say(`Too many wrong tries. Try again in ${fmtTime(left)}.`, true)
    }
    tick()
    ticker = setInterval(tick, 1000)
  }

  async function commit() {
    got.push(entry)
    entry = ''
    if (got.length < STEPS.length) { say(''); return draw() }

    // The last two entries are a new PIN and its confirmation.
    if (mode !== 'unlock' && got[got.length - 1] !== got[got.length - 2]) {
      got.length = mode === 'change' ? 1 : 0
      return refuse('Those did not match. Try again.')
    }

    busy = true
    const [path, body] =
      mode === 'unlock' ? ['/api/vault/unlock', { pin: got[0] }]
      : mode === 'choose' ? ['/api/vault/setup', { pin: got[0] }]
      : ['/api/vault/pin', { current: got[0], next: got[1] }]
    let status = 0
    let reply = {}
    try {
      const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      status = response.status
      reply = await response.json().catch(() => ({}))
    } catch {}
    busy = false
    if (!el.isConnected) return

    if (status === 200) {
      pinPad = null
      if (mode === 'change') { location.replace('#/vault'); return }
      return route()
    }
    got.length = 0
    refuse(status === 0 ? 'Could not reach the server.' : status === 401 ? 'Wrong PIN.' : reply.error || 'That did not work.')
    if (reply.retryIn > 0) block(reply.retryIn)
  }

  const press = (d) => {
    if (busy || Date.now() < blockedUntil) return
    if (d === 'back') { entry = entry.slice(0, -1); return draw() }
    if (entry.length >= 4) return
    entry += d
    draw()
    if (entry.length === 4) commit()
  }

  $('pin-pad').addEventListener('click', (e) => {
    const d = e.target.closest('button')?.dataset.d
    if (d !== undefined) press(d)
  })

  pinPad = { el, press }
  draw()
  if (state.retryIn > 0) block(state.retryIn)
  view.querySelector('.pin-pad button').focus({ preventScroll: true })
}

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })

/** A landscape tile: a still from the video (or a folder's first video), a title and a caption. */
function vaultTile({ href, name, caption, thumb, length, progress, watched, id }) {
  const el = document.createElement('a')
  el.className = 'card wide'
  el.href = href
  if (id !== undefined) el.dataset.vid = id
  el.innerHTML = `
    <div class="poster">
      <i class="tick" title="Watched"${watched ? '' : ' hidden'}>✓</i>
      <span>${esc(name)}</span>
      ${length ? `<b class="len">${esc(length)}</b>` : ''}
      <div class="progress-bar"${progress ? '' : ' hidden'}><i style="width:${Math.round((progress || 0) * 100)}%"></i></div>
    </div>
    <h3>${esc(name)}</h3>
    <p>${esc(caption)}</p>`
  if (thumb) {
    const img = new Image()
    img.loading = 'lazy'
    img.alt = ''
    img.addEventListener('load', () => img.classList.add('loaded'))
    img.addEventListener('error', () => img.remove())
    img.src = thumb
    el.querySelector('.poster').append(img)
  }
  return el
}

const partWay = (v) => (!v.watched && v.duration && v.position > 30 ? Math.min(1, v.position / v.duration) : 0)

function videoTile(v, queue) {
  const el = vaultTile({
    href: location.hash,
    id: v.id,
    name: v.name,
    caption: [v.height ? `${v.height}p` : null, v.added ? fmtArrived(v.added) : null].filter(Boolean).join(' · '),
    thumb: `/api/thumb/${v.id}`,
    length: v.duration ? fmtTime(v.duration) : '',
    progress: partWay(v),
    watched: v.watched,
  })
  el.addEventListener('click', (e) => {
    e.preventDefault()
    playVault(queue, queue.indexOf(v))
  })
  return el
}

/**
 * Play `queue[i]`, with the rest of the queue lined up behind it: when a
 * video ends the player starts the next on its own, and the Next button and
 * the "Up next" card do the same on demand.
 */
async function playVault(queue, i) {
  const item = queue[i]
  if (!item) return
  const stream = await api(`/api/vault/stream/${item.id}?caps=${encodeURIComponent(CAPS)}`).catch(() => null)
  if (!stream) {
    // Locked again (idle too long, or the server restarted): back to the PIN.
    if (player.root.classList.contains('open')) history.back()
    return route()
  }
  const progress = await api(`/api/progress/${item.id}`).catch(() => ({ position: 0 }))
  const startAt = !progress.watched && progress.position > 30 && progress.position < (stream.duration ?? Infinity) * 0.95 ? progress.position : 0
  const next = queue[i + 1]
  lastVaultPlayed = item.id
  player.open(stream, { name: item.name, type: 'private', private: true }, {
    startAt,
    streams: [stream],
    subtitle: [item.folder, queue.length > 1 ? `${i + 1} of ${queue.length}` : null].filter(Boolean).join(' · '),
    next: next ? { label: next.name, image: `/api/thumb/${next.id}`, play: () => playVault(queue, i + 1) } : null,
    onClose: refreshVaultTiles,
  })
}

/** After the player closes: bring the tiles' progress up to date and put focus back on what was playing. */
async function refreshVaultTiles() {
  if (!location.hash.startsWith('#/vault')) return
  const fresh = await api('/api/vault/library').catch(() => null)
  if (!fresh) return route()
  const byId = new Map(fresh.items.map((v) => [String(v.id), v]))
  for (const el of view.querySelectorAll('[data-vid]')) {
    const v = byId.get(el.dataset.vid)
    if (!v) continue
    const pct = partWay(v)
    el.querySelector('.tick').hidden = !v.watched
    el.querySelector('.progress-bar').hidden = !pct
    el.querySelector('.progress-bar > i').style.width = `${Math.round(pct * 100)}%`
  }
  const last = view.querySelector(`.grid [data-vid="${lastVaultPlayed}"]`) ?? view.querySelector(`[data-vid="${lastVaultPlayed}"]`)
  if (last) { last.focus({ preventScroll: true }); reveal(last) }
}

const shuffled = (list) => {
  const out = [...list]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

function vaultHome(items) {
  const folders = new Map()
  for (const v of items) {
    const list = folders.get(v.folder)
    if (list) list.push(v)
    else folders.set(v.folder, [v])
  }
  for (const list of folders.values()) list.sort(byName)
  const names = [...folders.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))

  view.replaceChildren()
  const head = document.createElement('section')
  head.className = 'vault-head'
  head.innerHTML = `
    <h1>Private</h1>
    <p>${fmtCount(items.length)} videos · ${names.length} folders</p>
    <div class="actions">
      <button class="btn" id="v-shuffle">${ICON.play} Shuffle everything</button>
      <button class="btn" id="v-lock">${ICON.lock} Lock</button>
      <a class="btn" href="#/vault/pin">Change PIN</a>
    </div>`
  view.append(head)
  $('v-shuffle').addEventListener('click', () => playVault(shuffled(items), 0))
  $('v-lock').addEventListener('click', () => { location.hash = '#/' })

  if (items.length === 0) {
    view.insertAdjacentHTML('beforeend', '<div class="empty">Nothing indexed here yet. A first scan of a large folder takes a few minutes.</div>')
    return
  }

  const queueOf = (v) => folders.get(v.folder)
  const railOf = (title, list) => {
    if (list.length === 0) return
    const row = document.createElement('section')
    row.className = 'row'
    row.innerHTML = `<h2>${esc(title)}</h2><div class="rail"></div>`
    row.querySelector('.rail').append(...list.map((v) => videoTile(v, queueOf(v))))
    view.append(row)
  }
  railOf('Continue watching', items.filter((v) => partWay(v) > 0 && partWay(v) < 0.95).sort((a, b) => (b.playedAt ?? 0) - (a.playedAt ?? 0)).slice(0, 20))

  const row = document.createElement('section')
  row.className = 'row'
  row.innerHTML = '<h2>Folders</h2><div class="grid vault"></div>'
  row.querySelector('.grid').append(...names.map((name) => {
    const list = folders.get(name)
    const seen = list.filter((v) => v.watched).length
    return vaultTile({
      href: `#/vault/folder/${encodeURIComponent(name)}`,
      name: name || 'Loose files',
      caption: `${list.length} video${list.length === 1 ? '' : 's'}${seen ? ` · ${seen} watched` : ''}`,
      thumb: `/api/thumb/${list[0].id}`,
    })
  }))
  view.append(row)

  railOf('Recently added', [...items].sort((a, b) => b.added - a.added).slice(0, 24))

  if (IS_TV) (view.querySelector('.rail .card') ?? view.querySelector('.grid .card'))?.focus({ preventScroll: true })
}

function vaultFolder(items, folder) {
  let order = 'name'
  try { order = localStorage.getItem('marquee.vault.sort') === 'added' ? 'added' : 'name' } catch {}
  const all = items.filter((v) => v.folder === folder)
  if (all.length === 0) { location.replace('#/vault'); return }
  const sorted = () => (order === 'added' ? [...all].sort((a, b) => b.added - a.added || byName(a, b)) : [...all].sort(byName))
  const total = all.reduce((sum, v) => sum + (v.duration ?? 0), 0)

  view.replaceChildren()
  const head = document.createElement('section')
  head.className = 'vault-head'
  head.innerHTML = `
    <h1>${esc(folder || 'Loose files')}</h1>
    <p>${all.length} video${all.length === 1 ? '' : 's'}${total ? ` · ${fmtRuntime(total)}` : ''}</p>
    <div class="actions">
      <button class="btn primary" id="v-play">${ICON.play} Play folder</button>
      <button class="btn" id="v-shuffle">Shuffle</button>
      <button class="chip" id="v-sort"></button>
      <a class="chip" href="#/vault">All folders</a>
    </div>`
  const grid = document.createElement('div')
  grid.className = 'grid vault'
  view.append(head, grid)

  const draw = () => {
    const list = sorted()
    $('v-sort').textContent = order === 'added' ? 'Newest first' : 'By name'
    grid.replaceChildren(...list.map((v) => videoTile(v, list)))
  }
  draw()

  // "Play folder" picks up where the folder was left: the first video not yet
  // finished, or the top once every one has been.
  $('v-play').addEventListener('click', async () => {
    const fresh = await api('/api/vault/library').catch(() => null)
    const seen = new Set((fresh?.items ?? all).filter((v) => v.watched).map((v) => v.id))
    const list = sorted()
    const start = list.findIndex((v) => !seen.has(v.id))
    playVault(list, Math.max(0, start))
  })
  $('v-shuffle').addEventListener('click', () => playVault(shuffled(all), 0))
  $('v-sort').addEventListener('click', () => {
    order = order === 'added' ? 'name' : 'added'
    try { localStorage.setItem('marquee.vault.sort', order) } catch {}
    draw()
    $('v-sort').focus()
  })
}

async function vaultPage(parts) {
  const state = await readVaultState()
  if (!state.configured) { location.replace('#/'); return }
  if (!state.pinSet) return pinScreen('choose', state)
  if (!state.unlocked) return pinScreen('unlock', state)
  if (parts[0] === 'pin') return pinScreen('change', state)

  const { items } = await api('/api/vault/library')
  if (parts[0] === 'folder') return vaultFolder(items, parts[1] ?? '')
  return vaultHome(items)
}

// A TV app sent to the background (Home, another input) must not come back
// showing what was on screen: stop, lock, and return to the public side.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden || !IS_TV || !inVault) return
  if (player.root.classList.contains('open')) { player.onClose = null; player.close() }
  lockVault()
  location.replace('#/')
})

// ------------------------------------------------------------------ router

const search = $('search')
let searchTimer

search.addEventListener('input', () => {
  clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    const q = search.value.trim()
    if (q.length >= 2) location.hash = `#/search?q=${encodeURIComponent(q)}`
    else if (location.hash.startsWith('#/search')) history.back()
  }, 250)
})
search.addEventListener('keydown', (e) => {
  // Down from the box goes to the results; Enter commits at once.
  if (e.key === 'ArrowDown' || e.key === 'Down') { e.preventDefault(); view.querySelector(FOCUSABLE)?.focus() }
  if (e.key === 'Enter' && search.value.trim().length >= 2) { clearTimeout(searchTimer); location.hash = `#/search?q=${encodeURIComponent(search.value.trim())}`; view.querySelector(FOCUSABLE)?.focus() }
})

function setActive(route) {
  document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === route))
}

async function route() {
  const hash = location.hash || '#/'
  const [path, query] = hash.slice(2).split('?')
  const q = new URLSearchParams(query ?? '').get('q') ?? ''
  const parts = path.split('/').filter(Boolean)

  window.scrollTo(0, 0)
  $('header').classList.toggle('solid', parts[0] !== undefined && parts[0] !== '')

  // Stepping out of the private section locks it behind you.
  const nowVault = parts[0] === 'vault'
  if (inVault && !nowVault) lockVault()
  inVault = nowVault
  pinPad = null
  $('vault-link').classList.toggle('active', nowVault)

  try {
    if (parts.length === 0) { setActive('home'); search.value = ''; await home(); checkUiBuild() }
    else if (parts[0] === 'movies') { setActive('movies'); await browse('movie', new URLSearchParams(query ?? '')) }
    else if (parts[0] === 'tv') { setActive('tv'); await browse('series', new URLSearchParams(query ?? '')) }
    else if (parts[0] === 'title' && parts[2]) { setActive(null); await detail(parts[1], decodeURIComponent(parts[2])) }
    else if (parts[0] === 'person' && parts[1]) { setActive(null); await person(decodeURIComponent(parts[1])) }
    else if (parts[0] === 'search') { setActive(null); await searchPage(q) }
    else if (nowVault) { setActive(null); await vaultPage(parts.slice(1).map(decodeURIComponent)) }
    else location.hash = '#/'
  } catch (err) {
    view.innerHTML = `<div class="empty">${esc(err.message)}</div>`
  }
}

// --------------------------------------------------- remote / D-pad focus

/**
 * Spatial navigation for remotes without a pointer.
 *
 * A TV D-pad sends arrow keys, but a browser only moves focus with Tab. This
 * moves focus to the nearest focusable element in the pressed direction,
 * weighting drift off-axis more than distance along it so a press to the
 * right lands on the next card in the same row, not one on the row below.
 */
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([type="range"]), [tabindex]:not([tabindex="-1"])'

function visible(el) {
  const r = el.getBoundingClientRect()
  return r.width > 0 && r.height > 0 && el.offsetParent !== null
}

function moveFocus(direction, root = document) {
  const all = [...root.querySelectorAll(FOCUSABLE)].filter(visible)
  const current = document.activeElement
  if (!current || current === document.body || !all.includes(current)) {
    ;(all.find((el) => el.closest('main')) ?? all[0])?.focus()
    return
  }

  const c = current.getBoundingClientRect()
  const horizontal = direction === 'ArrowLeft' || direction === 'ArrowRight'
  const cx = c.left + c.width / 2
  const cy = c.top + c.height / 2

  let best = null
  let bestScore = Infinity
  for (const el of all) {
    if (el === current) continue
    const r = el.getBoundingClientRect()

    // "Ahead" is judged edge to edge, not centre to centre: a full-width
    // scrubber's centre is far to the right of a button beneath its left end,
    // yet it is not to the right of that button.
    const ahead =
      direction === 'ArrowRight' ? r.left >= c.right - 4
      : direction === 'ArrowLeft' ? r.right <= c.left + 4
      : direction === 'ArrowDown' ? r.top >= c.bottom - 4
      : r.bottom <= c.top + 4
    if (!ahead) continue

    // Anything sharing the current row (or column, for vertical moves) beats
    // anything that does not, however close the latter is.
    const sameLine = horizontal
      ? r.bottom > c.top && r.top < c.bottom
      : r.right > c.left && r.left < c.right

    const along =
      direction === 'ArrowRight' ? r.left - c.right
      : direction === 'ArrowLeft' ? c.left - r.right
      : direction === 'ArrowDown' ? r.top - c.bottom
      : c.top - r.bottom
    const drift = horizontal ? Math.abs(cy - (r.top + r.height / 2)) : Math.abs(cx - (r.left + r.width / 2))
    const score = along + drift * 2.5 + (sameLine ? 0 : 1e6)

    if (score < bestScore) {
      bestScore = score
      best = el
    }
  }

  if (best) {
    best.focus({ preventScroll: true })
    reveal(best)
  }
}

/**
 * Bring the focused element into view, by arithmetic rather than
 * scrollIntoView. On webOS a smooth scrollIntoView is restarted by every
 * keypress and fights the rail's scroll-snap, so a run of presses leaves the
 * focused card off-screen. Positions are computed and applied directly; a TV
 * gets an instant jump, a desktop keeps the animation.
 */
function reveal(el) {
  const behavior = IS_TV ? 'auto' : 'smooth'
  const r = el.getBoundingClientRect()

  // Inside a scrolling menu the panel moves, not the page.
  const menu = el.closest('.menu')
  if (menu) {
    const mr = menu.getBoundingClientRect()
    if (r.top < mr.top) menu.scrollTop += r.top - mr.top - 8
    else if (r.bottom > mr.bottom) menu.scrollTop += r.bottom - mr.bottom + 8
    return
  }

  const rail = el.closest('.rail')
  if (rail) {
    const rr = rail.getBoundingClientRect()
    const left = rail.scrollLeft + (r.left - rr.left) - (rr.width - r.width) / 2
    rail.scrollTo({ left: Math.max(0, left), behavior })
  }

  // Keep the item clear of the fixed header and roughly centred vertically.
  const headerClearance = 96
  const top = window.scrollY + r.top - Math.max(headerClearance, (window.innerHeight - r.height) / 2)
  window.scrollTo({ top: Math.max(0, top), behavior })
}

const LEGACY_ARROWS = { Left: 'ArrowLeft', Right: 'ArrowRight', Up: 'ArrowUp', Down: 'ArrowDown' }

document.addEventListener('keydown', (e) => {
  if ($('player').classList.contains('open')) return // the player has its own keys

  // webOS Back outside the player: step back through the app, exit at the root.
  // The TV app sets disableBackHistoryAPI, so this key reaches the page at all;
  // without it webOS performs a silent history.back() itself and the page only
  // ever sees the keyup, which is how Back used to close a film instead of the
  // menu that was open in it.
  if (e.keyCode === 461 || e.key === 'Escape') {
    e.preventDefault()
    if (location.hash && location.hash !== '#/') history.back()
    else if (IS_TV && e.keyCode === 461) window.close()
    return
  }

  // On the PIN screen, digits from a keyboard or the remote's number keys go
  // straight to the PIN, wherever focus happens to be on the pad.
  if (pinPad && pinPad.el.isConnected && e.target.tagName !== 'INPUT') {
    const digit = /^[0-9]$/.test(e.key) ? e.key
      : e.keyCode >= 48 && e.keyCode <= 57 ? String(e.keyCode - 48)
      : e.keyCode >= 96 && e.keyCode <= 105 ? String(e.keyCode - 96)
      : null
    if (digit !== null) { e.preventDefault(); pinPad.press(digit); return }
    if (e.key === 'Backspace') { e.preventDefault(); pinPad.press('back'); return }
  }

  const key = LEGACY_ARROWS[e.key] ?? e.key
  if (!key.startsWith('Arrow')) return
  // Leave left/right alone inside a text field; up/down still move out of it.
  if (e.target.tagName === 'INPUT' && (key === 'ArrowLeft' || key === 'ArrowRight')) return

  e.preventDefault()
  // On a title page the header is not part of the D-pad's world: Back is how
  // you leave, as on any TV app. Elsewhere Up from the top row reaches it.
  moveFocus(key, IS_TV && location.hash.startsWith('#/title') ? view : document)
})

// On a TV nothing is focused after navigation, which leaves the D-pad dead
// until the first press. Land on the primary action instead.
document.body.classList.toggle('tv', IS_TV)

if (IS_TV) {
  // A new page must leave the remote somewhere sensible: on its primary
  // action when it has one. That button arrives a beat after the page shell
  // (it waits on the stream list and progress), so focus that landed on the
  // shell's first link in the meantime -- the small Back link -- is moved on
  // when the button appears. Left there, the big Play button looks selected
  // while OK actually fires Back.
  const provisional = () => {
    const a = document.activeElement
    return !a || a === document.body || a.classList.contains('back')
  }
  const observer = new MutationObserver(() => {
    if (!provisional()) return
    const target = view.querySelector('.btn.primary') ?? view.querySelector(FOCUSABLE)
    if (target && target !== document.activeElement) target.focus({ preventScroll: true })
  })
  observer.observe(view, { childList: true, subtree: true })
}

window.addEventListener('hashchange', route)
readVaultState()
window.addEventListener('scroll', () => {
  if (!location.hash || location.hash === '#/') $('header').classList.toggle('solid', window.scrollY > 40)
}, { passive: true })

route()
