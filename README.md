# Marquee

A self-hosted media server. Indexes local files, streams them to any browser on
your network, and transcodes on the fly when the client cannot play the file as-is.

Built around a **source abstraction**: the local disk library is one provider
among many, so streaming providers can be added later without touching the
server, the UI, or the player.

## Quick start

```bash
npm install
npm start
```

Then open the URL logged at startup — it prints your LAN address, which is what
a TV or phone should use.

## Configuration

`marquee.config.json` in the project root:

```json
{
  "port": 8080,
  "host": "0.0.0.0",
  "libraries": [
    { "name": "Movies", "path": "D:/Movies", "kind": "movies" },
    { "name": "TV",     "path": "E:/TV",     "kind": "tv" }
  ]
}
```

New files are picked up automatically (the library roots are watched);
`POST /api/scan` forces a pass, for instance after editing the library list.

### External drives

An offline library root is skipped wholesale and its rows are left untouched.
Unplugging a drive will *not* wipe your library or watch history — the titles
simply stop appearing until the drive returns. This is deliberate; see
`src/scan/scanner.ts`.

### Private libraries

Add `"locked": true` to a library and it is indexed and playable but kept
behind a PIN:

```json
{ "name": "Private", "path": "D:/Private", "kind": "mixed", "locked": true }
```

- A padlock appears in the header. The first visit asks you to choose a
  four-digit PIN; after that the section opens only with it. Digits can be
  typed on a keyboard, pressed on the remote's number keys or picked from
  the on-screen pad.
- Nothing in a locked library appears on the home screen, in browse, search,
  New Arrivals, Continue Watching or the TV's DLNA browser, and no file name
  from it is ever sent to TMDb or a subtitle provider. `/api/status` does
  not list the library either.
- Until it is unlocked the server answers 404 for every stream, thumbnail,
  scrub sheet, progress and subtitle request that names one of its files
  (`src/vault/routes.ts`), so the lock is not just a hidden page.
- It locks again when you leave the section, when the TV app goes to the
  background, after 30 minutes unused, and when the server restarts. Five
  wrong PINs start a wait that doubles with each further miss.
- Inside, files appear as they sit on disk: one tile per top-level folder,
  one per video, with stills cut from the videos themselves. **Play folder**
  starts at the first video not yet finished and runs through the rest back
  to back; **Shuffle** does the same in random order; picking a video plays
  it and then carries on down the folder.
- Forgotten PIN: stop the server, run `npm run vault:reset`, start it again
  and choose a new one. Watch history is kept.

The PIN protects the app, not the disk. Anyone who can browse the folder on
the PC itself can still open the files, and traffic on the home network is
plain HTTP.

## How playback works

Three modes, picked per file in `src/stream/compat.ts`:

| Mode | When | Cost |
|---|---|---|
| **direct** | Browser-playable container *and* codecs | none — raw bytes with range seeking |
| **remux** | Codecs fine, container wrong (most MKVs) | negligible — `-c copy`, no re-encode |
| **transcode** | HEVC, DTS, AC-3, anything unplayable | real — hardware encoder |

The remux path matters: most libraries are majority-MKV, and rewrapping is
roughly disk speed where a full transcode would pin the CPU.

Decisions are **per client and per stream**. The player detects what it can
decode with `canPlayType` and sends it as `?caps=h264,hevc,aac,ac3,…` on every
stream request; the server (`plan()` in `src/stream/compat.ts`) copies each
stream the client can handle and re-encodes only the one it cannot. In
practice: a desktop browser gets H.264 + AC-3 with just the audio converted,
while an LG TV — which decodes HEVC and AC-3 natively but refuses Matroska —
gets its MKVs rewrapped with nothing re-encoded at all. Without `caps`, the
conservative desktop set applies.

Whatever goes through ffmpeg is wrapped in the client's **stream format**:
fragmented MP4 for browsers, or an MPEG transport stream for a client that
sends `ts` in its `caps`. The two carry different codec sets (no VP9/AV1,
Vorbis or FLAC in a transport stream), and the planner accounts for that when
it decides what can be copied.

### What the LG webOS pipeline actually accepts

Measured on a 65UQ70006LB (webOS 22), driving the TV's own `<video>` through
the remote inspector, because `canPlayType` is not to be trusted there:

| Stream | Result |
|---|---|
| Any progressive MP4, direct | **stalls** after ~320 KB, no error, every file |
| MKV, direct | plays (despite `canPlayType` saying no) |
| Fragmented MP4 streamed from ffmpeg, any fragment layout | plays **two fragments, then freezes** — keyframe-only, timed, CMAF, all of them; the TV keeps downloading (~10 MB) but never demuxes fragment three |
| Fragmented MP4 with AC-3 copied in | rejected instantly (`MEDIA_ERR_SRC_NOT_SUPPORTED`) |
| **MPEG-TS** streamed from ffmpeg, H.264 or HEVC, AAC or AC-3 copied | **plays indefinitely**, seeked or not |
| MPEG-TS with E-AC-3 copied in | freezes within two seconds |

The two-fragment freeze is what looked like "audio but a black picture": the
first couple of seconds play, then the pipeline sits on a frozen frame while
the clock stops. So a TV client sends `nodirect` and `ts`, keeps `ac3`, and
drops `eac3`: everything becomes a transport stream with video and audio
copied, and only E-AC-3 (and anything a transport stream cannot carry) is
converted. First frame is around a second.

Debugging knobs on the stream routes: `?x=<variant>` selects a named mux
variant (`MUX_VARIANTS` in `src/stream/transcode.ts` — `keyframes`, `timed`,
`cmaf`, `ts` and a few timestamp variants, which is how the table above was
produced); `?plain=1` drops the DLNA headers and `?full=1` answers `bytes=0-`
with a 200. Every stream logs, on close, how many bytes the client actually
read — that number is what distinguishes "rejected our headers" from "stopped
decoding". `ares-inspect --device tv --app com.marquee.tv` opens a DevTools
protocol proxy to the running TV app; `Page.captureScreenshot` needs
`fromSurface: false` there or it returns black, and it can never show the
video plane itself — read `currentTime` and `buffered` instead.

The hardware encoder is **detected at startup by actually encoding a few
frames** — `ffmpeg -encoders` only reports what the binary was compiled with,
which says nothing about whether the driver works.

## API

| Route | Purpose |
|---|---|
| `GET /api/catalog?type=movie\|series&search=` | Browse, across all sources |
| `GET /api/meta/:type/:id` | Detail; series include their episodes |
| `GET /api/streams/:type/:id` | Every way to play it, best first |
| `GET /api/stream/:mediaId` | Direct file, with HTTP range support |
| `GET /api/transcode/:mediaId?t=` | ffmpeg pipe; `t` seeks in seconds |
| `GET \| POST /api/progress/:mediaId` | Resume position |
| `GET /api/continue` | Partially watched items, newest first |
| `GET /api/recent?limit=` | New arrivals: latest works by file time, one card per film or show |
| `GET /api/subtitle/:id` | WebVTT, with any saved timing correction applied |
| `POST /api/subtitle/:id/sync` | Save `{ offset, rate }` for a subtitle |
| `GET /api/subtitles/find/:mediaId?lang=` | Online subtitle candidates for a file, best first |
| `POST /api/subtitles/fetch/:mediaId` | Download `{ provider, id }`, save beside the video, index it |
| `GET /api/thumb/:mediaId` | Still frame, generated and cached on first request |
| `POST /api/scan` | Re-index, then fetch metadata for anything new |
| `POST /api/metadata?force=` | Metadata lookup alone |
| `GET /api/status` | Counts, libraries, active encoder |

## Adding a source

Implement `Source` from `src/sources/types.ts` and register it:

```ts
import { register } from './sources/registry.ts'

register({
  id: 'example',
  name: 'Example',
  types: ['movie'],
  async catalog(req) { /* ... */ },
  async streams(type, id) { /* ... */ },
})
```

`catalog` is optional — omit it for a stream-only source that resolves items
discovered elsewhere. A failing source is isolated and never breaks a request.

The interface is deliberately close in shape to Stremio's addon protocol, so an
existing addon can be wrapped by an adapter rather than reimplemented.

## Development

```bash
npm run dev        # watch mode
npm test           # unit tests
npm run typecheck  # tsc --noEmit
```

The filename parser (`src/scan/parse.ts`) is the fiddliest part and has the most
tests. Add a case there before changing its heuristics — particularly around
titles that contain year-shaped numbers (`1917`, `2012`, `Blade Runner 2049`).

## Works, collections and duplicates

The catalog addresses **works**, not files. A work is often backed by several
files — a 1080p rip and a 360p re-encode of the same episode — and those
collapse into one card, with the alternatives offered in the stream picker.

Grouping happens in three passes, each safe only because of what precedes it:

1. **Filename parsing** (`src/scan/parse.ts`) — seasons/episodes, absolute
   fansub numbering, `Episode N`, release-group prefixes, year disambiguation.
2. **Folder inference** (`inferNumberedSeries` in `src/scan/scanner.ts`) — a
   folder of year-less files distinguished only by a number is a series.
   This *cannot* be done per filename: `Rocky 4` and `Alien 3` are films.
   The presence of a year is what keeps real box sets out of it.
3. **Catalog grouping** (`src/sources/local.ts`) — identical keys merge,
   year-less entries fold into a year-bearing twin when unambiguous, and a
   folder holding several distinct films becomes a **collection**.

### New arrivals

The home screen's **New Arrivals** row (`src/sources/recent.ts`) ranks works
by when they entered the library — the moment the scanner first saw the file.
The initial import is the exception: one first scan discovers an existing
library all at once and would call everything new, so for those files the
modification time stands in. (A file *moved* in later keeps its old mtime,
which is why the scan time is the right signal once the library exists.)
Several encodes of one film are one card; a show is one card counting the
episodes that arrived within a day of its newest one, so a season drop reads
"10 episodes" and a weekly release reads "New episode".

The index keeps itself current: every library root is watched recursively
(`src/scan/watch.ts`) and a change triggers a scan fifteen seconds after the
last one, with a half-hourly scan as a backstop and one pass at startup. A
scan while one is running queues a single catch-up pass. Only new or changed
files are probed, so a pass over an unchanged library is a few seconds of
directory listing.

## Browsing and marking

Movies and TV each have a browse page: sort by title, recently added, rating
or year; filter by genre and by unwatched; an A–Z bar (title order only) that
jumps to and focuses the first title of a letter, so it works from a remote.
The state lives in the URL, so Back returns to the same view. Sorting and
filtering happen in the browser over the whole catalogue in one request; at a
few thousand titles that is instantaneous and needs no paging API.

Every film and show can be marked **watched** or **unwatched** and added to
**My List** (a home-screen row). "Watched" is not a separate flag: it writes
the same `progress` rows playback does, so marking a film by hand and reaching
its end are the same fact, and a show is watched when every episode is. Cards
show a tick when watched and a bar when part-way; episode rows do the same.
Routes: `POST /api/watched/:id {watched}`, `PUT|DELETE /api/list/:id`,
`GET /api/list`.

## Search

The header box searches titles (matching TMDb names as well as file names,
accent-insensitively), people (cast, directors, creators, with how many of
their titles you have), genres (as links into the filtered browse pages) and
episodes (by their real TMDb titles). Results are one page, `#/search?q=…`,
so Back returns to where you were.

## Artwork cache

Every TMDb image URL in an API response is rewritten to `/api/img/<size>/<file>`
(an `onSend` hook in `src/server.ts`); the first request fetches the image and
keeps it under `data/img/`, after which posters, backdrops, stills and
headshots come from the LAN with immutable cache headers, and the library
browses with the internet down. DLNA keeps the original URLs, since a TV's own
media browser fetches art itself.

## 10-bit and HDR

Roughly a quarter of an anime-heavy library is 10-bit HEVC. The LG TV decodes
it (and HDR) natively, so the TV path copies it untouched. A browser re-encode
is pinned to 8-bit 4:2:0 (`videoFilters` in `src/stream/transcode.ts`) — the
software encoder would otherwise emit High 10, which no browser plays — and an
HDR source (PQ or HLG, recorded at probe time) is tone-mapped to BT.709 first
(zscale + hable), at roughly 70 fps for 1080p on this machine. The version
picker labels tracks "HEVC 10-bit" and "HDR".

## Details pages

A film or show page carries rating, certification, tagline, director or
creator, the cast with headshots, and **More like this**: TMDb's
recommendations for the title, filtered to what the library actually holds
(the ids are stored with each title's metadata; resolution against the
library happens at request time, so it stays right as files come and go).
Every person is a link to a page listing everything in the library they
appear in, with the role. A show's page pulls per-season detail from TMDb the
first time it is opened (`src/meta/seasons.ts`, cached for good): season
names, posters and overviews, and each episode's real title, synopsis, still
and air date, which replace the file-derived guesses where the file name had
nothing better.

## Player extras

- **Subtitle appearance**: text size (four steps) and background on/off in
  the subtitle menu, remembered per device.
- **Playback speed** (0.75× to 2×) in the settings menu, reset on each open.
- **Chapters** from the container are marks on the scrubber, a list in the
  settings menu, and skip targets for the remote's channel keys (PageUp /
  PageDown; `.` and `,` on a keyboard). Files without chapters skip a minute.
- **Scrub thumbnails**: the first play of a file starts a background ffmpeg
  pass that samples a keyframe every 10 s into 10×10 JPEG sheets under
  `data/trick/` (`src/stream/trickplay.ts`); once built, hovering the scrubber
  or seeking with the remote shows the frame where the seek will land.

## Continue Watching and Next Up

The home row mixes two things, as the streaming apps do: films and episodes
left part-way (30 s in to 95% through), and for any show whose most recent
episode was finished (the end reached, or past 90%), the episode after it,
marked *Up next*. The series page's Play button follows the same rule
(`pickNextEpisode` in `src/sources/continue.ts`): resume the episode you were
in, else play the one after the last you finished, else the first you have
not. Everything is derived from `progress` at request time; nothing is stored
that could go stale.

## Audio tracks

Files with several audio tracks (dual-audio anime, commentaries) list them in
the player's settings menu, labelled by language, title and format
("Japanese · AAC 2.0"). Choosing one reopens the stream at the same position
with that track (`&a=<n>` on the transcode route; a chosen track always goes
through ffmpeg, since a browser cannot switch the native tracks of a file it
plays direct). The choice is remembered per title on that device, so a show
picked in Japanese stays in Japanese. Tracks are recorded at probe time; files
indexed before this existed are probed once, on demand, when first opened.

## Renames and moves

A file that disappears from one path and reappears at another with the same
size and modification time is recognised as the same file (`selectTwin` in
`src/scan/scanner.ts`): its row is re-pointed rather than replaced, so watch
history, subtitle timing corrections and its arrival date survive a folder
rename or a tidy-up. `npm run tidy` does the same for films sitting loose in a
library root, moving them into `Title (Year)/` folders.

## Subtitles

Both sidecar files (`Movie.en.srt`, a `Subs/` folder) and subtitle streams
muxed into the container are indexed. Everything is converted to **WebVTT** on
request and cached — browsers reject SRT outright. Legacy files are frequently
Windows-1252, so a failed decode is retried with explicit charsets before
giving up. Bitmap subtitles (PGS/VobSub) are skipped: they would need OCR.

### Finding subtitles online

When a file has no subtitles (or not the ones you want), the player's subtitle
menu offers **Find subtitles online…**. Marquee asks every configured
provider — OpenSubtitles and Subdl are built in (`src/subs/`) — for this exact
file, identified by the OpenSubtitles hash of its bytes where possible and by
TMDb id otherwise, merges the answers and ranks them: an exact-file match
first, then how closely the release name matches the file name, then
popularity. Picking one downloads it, saves it beside the video under the
sidecar naming the scanner already understands (`Film.en.srt`, `.hi` for
hearing-impaired), indexes it, and switches to it. From then on it is an
ordinary subtitle: available on every device, with timing correction.

```json
"subtitles": {
  "languages": ["en"],
  "opensubtitles": { "apiKey": "…", "username": "optional", "password": "optional" },
  "subdl": { "apiKey": "…" }
}
```

Both services issue free API keys. OpenSubtitles limits downloads per day
(more with an account login, which is what the optional username and password
are for). Keys may also be supplied as `OPENSUBTITLES_API_KEY` and
`SUBDL_API_KEY` in the environment.

### Timing correction

Mistimed subtitles can be fixed while watching. In the player, `g`/`h` nudge
the showing track 0.1 s earlier/later (`G`/`H` for 0.5 s), and the captions
menu adds a **rate** control for drift that grows over time — the classic
25 fps text on a 23.976 fps video, which gains about 2.5 s a minute; presets
cover both directions.

Nudges apply instantly to the cues already in the browser and are saved to the
server ~1 s later, **per subtitle**, so the same file is fixed on every device.
The server bakes the correction into the served WebVTT (`src/stream/retime.ts`)
at request time, so the ffmpeg conversion cache is never invalidated.

## Artwork and metadata

Card art is a still pulled from the video at 20% of its runtime — opening
frames are usually black or a distributor logo. Generated on first request and
cached under `data/thumbs/`.

With a TMDb key in `marquee.config.json` (or `TMDB_API_KEY` in the
environment), posters, backdrops, overviews, genres and ratings are fetched
once per work into the `metadata` table and never re-requested — misses are
recorded too, so unparseable names are not retried on every scan. Series are
grouped by their TMDb name, which is what merges "Boku No Hero Academia" and
"My Hero Academia" into one show. Poster images are served from TMDb's CDN,
not cached locally.

A second request per matched title fetches what the detail page shows beyond
the card: cast with headshots, director or creator, certification, tagline
and the vote count behind the rating. Titles matched before this existed are
back-filled after the next scan, a few at a time.

## TV playback via DLNA

Marquee is also a **UPnP/DLNA media server**, so a smart TV finds it in its own
media player with no browser and no app: on an LG it appears under
**Input → Home Dashboard**, on a Samsung under **Sources**. Enabled by default;
`marquee.config.json` accepts `"dlna": { "enabled": true, "name": "Marquee", "host": "192.168.x.x" }`
(`host` only matters on machines with several network adapters).

The tree a TV browses: **Continue Watching · New Arrivals · Movies · TV Shows ·
Collections**, with multi-season shows opening to season folders. Every entry carries poster
art, year, duration and resolution.

Playback over DLNA is deliberately **different from the browser**: the raw file
is offered first, because a TV decodes far more than a browser does — MKV,
HEVC, AC-3 and DTS all play direct, with byte-range seeking. The transcode is
listed second as a fallback. For a library that is one-third HEVC, that means
the TV path barely touches the CPU.

Implementation lives in `src/dlna/`: `ssdp.ts` (discovery: M-SEARCH replies
and periodic NOTIFY announcements — both are needed, TVs use both),
`content.ts` (ObjectID tree → DIDL-Lite), `routes.ts` (device and service
descriptions, SOAP control, event subscriptions). The device UUID is persisted
in `data/dlna.json` so a TV does not accumulate one dead entry per restart.

Not carried over DLNA: resume position (the protocol has no standard for it)
and subtitle timing corrections (external subtitles over DLNA are vendor
specific; on the roadmap).

## TV app (LG webOS)

DLNA cannot carry the UI, only a folder tree. For Marquee's own interface on
an LG TV, `tv/webos/` is a webOS app: a small connect screen that remembers
the server address, checks it answers, and hands the screen to the web UI —
so the TV always runs the current version with no repackaging. If the
remembered address stops answering (typically the PC got a new DHCP lease
after a reboot), the screen sweeps the same subnet for a Marquee server and
remembers the one it finds; a DHCP reservation for the server PC in the
router avoids even that wait.

```bash
npm install -g @webos-tools/cli
ares-package tv/webos -o dist                 # -> dist/com.marquee.tv_<ver>_all.ipk
ares-setup-device                             # add the TV: its IP, port 9922, passphrase from Developer Mode
ares-novacom --device tv --getkey             # once, with the Developer Mode passphrase
ares-install --device tv dist/com.marquee.tv_0.1.4_all.ipk
ares-launch  --device tv com.marquee.tv
```

Requires a free LG developer account and the **Developer Mode** app from the
LG Content Store (Dev Mode Status and Key Server both on). LG expires Developer
Mode sessions on a countdown that the app lets you extend; sideloaded apps stop
until it is extended again. That is LG's policy for all sideloading.

The web UI itself is TV-aware: arrow keys move focus spatially between cards
and player controls (`moveFocus` in `src/web/app.js`, edge-based with a
same-row preference so Right along the control bar never jumps to the
scrubber), focus changes scroll the target into view by arithmetic rather than
`scrollIntoView`, Back (webOS key 461) steps back through the app, the player
handles the remote's media keys, and a CSS fallback covers webOS 22's
Chromium 87 lacking `aspect-ratio`. Held seek keys are coalesced: the scrubber
follows every repeat, the stream reopens once the key goes quiet.

Two webOS rendering rules matter for the player: the TV composites video on a
separate plane *behind* the page, so while something plays the page must be
transparent over the picture (`html.playing` in `index.html`), and the
`<video>` must not carry `crossorigin`, or the plane stays black with the audio
still running.

The connect screen retries its probe for about thirty seconds before showing
the address form, and probes again the moment the app returns to the
foreground — the TV's network stack is often still waking up when it relaunches
the app after standby.

`appinfo.json` sets `disableBackHistoryAPI: true`, and that line is load-bearing.
Without it webOS handles the remote's Back key itself with a silent
`history.back()`; the page never receives the keydown, only the keyup, so no
handler on the page can intercept it — which is how Back used to close a film
instead of the subtitle menu open inside it. With the flag, key 461 reaches the
page and the app decides: close the menu, close the player, step back through
the app, or exit at the home screen.

The server sends `Cache-Control: no-cache` for the web UI. A TV browser applies
heuristic freshness otherwise and keeps running a stale `app.js` for minutes
after an update; on a LAN the revalidating 304 costs nothing.

## Not done yet

- **Fire TV app** — the web UI works in Silk today; a native Android TV app with
  ExoPlayer would decode MKV/HEVC/AC-3 on the stick itself
- **"Play on TV"** — cast from the phone/laptop UI to a DLNA renderer (the LG
  exposes `AVTransport`)
- Users and profiles — progress is currently shared by everyone on the LAN
- HLS, for seekable transcoded playback
- Users and authentication — **currently anyone on your network has full access**
- Remote access outside the LAN
