# Thoth

A self-hosted comic and manga server. Point it at folders of `.cbz`, `.zip` or `.pdf` files and
read them in the browser on any device, with reading progress kept per user.

No dependencies — plain HTML/CSS/JS plus a small Node server (Node.js 18+).

## Features

- **Libraries**: each library is a folder on the server. Every folder inside it that contains books
  becomes a **series**; each file is a **book**. The first scan reads everything; after that, quick scans at
  startup and on a schedule (default hourly) only look into folders that changed, and only new or changed
  files are opened again. Full scans run only when you ask. Each library has a **default order** (A–Z,
  recently added, recently updated or score), a default chapter layout and a default reading mode.
- **Network shares as libraries** (Windows shared folders, Samba, NAS): type the share as the library's folder —
  `\\NAS\Comics\Manga`, `//NAS/Comics`, `smb://NAS/Comics` (also `cifs://`) or `nfs://NAS/volume1/comics`.
  - *Windows server:* used directly. A share that asks to sign in gets a **user name and password** in the
    library's settings (fields shown for a network address). They're kept on the server only (`data/shares.json`:
    never sent to the browser, not logged, not in backups; forgotten with the last library on that share), and
    Thoth signs in itself (`net use`, the password typed into its standard input, not on a command line) at
    startup, before scans and when the library is saved. Running Thoth as a Windows service? Its account doesn't
    see your mapped drive letters (Z:) — use the `\\NAS\share` address instead.
  - *Linux / macOS server:* the share has to be mounted by the system (that takes root). An `smb://` or `nfs://`
    address is looked up among the mounted shares and used through its mount point; one that isn't mounted is
    refused **with how to mount it** (the `/etc/fstab` line — SMB with a credentials file — and the commands to
    run). The folder browser lists the mounted network shares. Docker: mount the share on the host and add it as a
    volume.
  - *An unreachable share doesn't empty the library:* a server that doesn't answer is reported (within 15 s,
    `THOTH_SHARE_TIMEOUT_MS`) and the scan stops with nothing removed; a folder that couldn't be read for a moment
    (a network hiccup) keeps its works and books until a scan can read it.
- **Metadata** from `ComicInfo.xml` inside CBZ files (title, number, summary, authors, publisher,
  genres, release date, manga reading direction, webtoon format). Administrators can override any of it;
  their edits survive rescans.
- **Online metadata** (like Jellyfin): summary, status, year, type (manga, manhwa, manhua, webcomic, comic,
  novel, book), authors, genres/tags, rating, alternative titles and covers from AniList, MangaDex,
  MangaUpdates, Kitsu, MyAnimeList, Open Library, Google Books and Comic Vine. Each library chooses which
  sources to use and in what order. See [Online metadata](#online-metadata).
- **Folder metadata sources**: your own JSON files matched by name (`11.json` → `11.cbz`), managed on the
  Metadata sources page. See [Metadata sources page and folder sources](#metadata-sources-page-and-folder-sources).
- **Browse**: Home (*Keep reading*, *On deck* = next book in series you've started, recently added),
  per-library grids with text search, sort, read status and an **advanced search** (*Search & filters*): every
  type, status, genre, tag, person (writers, artists, … in any role) and metadata state can be **included or
  excluded** (click once to include, twice to exclude), combined with a year range and an author. Works need all
  included genres/tags/people and none of the excluded ones; for type, status and metadata any included value matches. Each value shows how many works
  have it, the chosen criteria show as removable chips, and the address keeps them (bookmarkable). Genre, tag
  and people chips on a work page open the library filtered by them. Works can also be sorted by **score**
  (best first, works without one last). Click a work's cover to see it full size. Global search covers series, books, authors,
  genres, tags, collections and read lists.
- **Four caches, each its own process** (started when needed and kept open, shown on the
  Processes page): **Pages** (chapter pages, the next ones read ahead), **Covers** (in memory and on disk, read ahead
  after scans), **Works** and **Search**. If a cache process can't start, that cache runs inside the server.
- **Search cache:** an index of every work's titles, genres (categories), tags and people answers the search box
  and the *Search & filters* panel's find boxes (any genre, tag or person, not only those listed), counting only
  works in the libraries the user may see; recent answers are kept. A work is found by **any title it's known
  by**: the one shown, its alternative titles (edits, `ComicInfo.xml`, folder JSON, every matched site), each
  matched site's own title, its folder name and the titles of works merged into it — in every library, in the
  search box and in the library list's search alike.
- **Works are cached too**: work lists, filters, work pages and Home are answered from a key-value cache of
  ready answers (per user, `THOTH_RESPONSE_CACHE_MB`, default 32) until something changes (any edit, scan or
  metadata update, or that user's reading progress). After every scan the **covers of every work are read
  ahead** into the cover cache, one at a time in the background, so big grids never wait for archives.
- **Pages and covers are fast**: they're answered from a key-value cache (recent images in memory,
  `THOTH_MEDIA_CACHE_MB`, default 128; covers also on disk in `data/cache/thumbs/`, so thousands of covers
  aren't read from their archives again after a restart). What isn't cached is read by a separate media
  process, started when needed and closed when idle; reading a page also reads the next three, so turning
  pages is answered from memory.
- **Big libraries**: tens of thousands of works stay quick. Each work's merged metadata and view are worked out
  once and reused until something about it changes; grouping versions into works, filters and counts are reused
  until anything changes, and full work objects are built only for the page of results you're looking at.
  Changing filters or the order shows *Updating…* over the grid while new results load.
- **Page cache**: pages you've opened are kept in the browser. Switching between them within a minute needs
  no request at all; after that, or after something changed, the page shows at once and refreshes in the
  background.
- **Deleting works** (administrators, work page → *Delete*): **hide** it (logical delete: gone for everyone,
  files untouched, stays hidden after scans; *Hidden works* on the library page lists them with *Restore*) or
  **delete its files** from the disk (physical: type the title to confirm; the work's folder goes too if it's
  left empty; files the server can't delete — read-only mounts, no permission — are reported and kept). With
  several versions you choose this version or all of them. When download jobs keep the work up to date, the
  dialog names them and offers **Also take it out of the download jobs that keep it updated**; otherwise a work
  deleted with its files is downloaded again, whole, on those jobs' next run (they forget the chapters deleted).
- **Going back** (browser Back or the back link) returns to exactly where you were: same scroll position, the
  same works loaded with *Load more*, same search, order and filters.
- **Layout**: pages use the whole width. Tiles fill each row exactly: the number of columns follows the screen
  size (bigger screens, bigger tiles), and the tile size is the same on every page and in every library.
- **Work page**: chapters as **tiles or a list**, **first or last chapter first** (both: library default,
  changeable per work; readers can flip the order on the page, remembered per work). A one-shot shows
  its **pages** instead, each opening the reader at that page.
- **Reader**: left to right, right to left (manga) and continuous (vertical scroll, webtoon); fit to screen, width,
  height or original size (each user picks the **default page size** in Settings — automatic is fit width when
  scrolling, fit screen when turning pages; a size picked in the reader is remembered per work); keyboard, tap zones, swipe and a page slider; preloads upcoming pages; saves
  your page as you read and offers the next book at the end. The **default reading mode** is set per library
  (or automatic from the files/metadata) and per work; a mode picked in the reader is remembered per work
  in that browser until an administrator changes the default.
- **Progress**: per user; mark books or whole series as read/unread.
- **Collections** (groups of series) and **read lists** (books from any series, in reading order). Each user has
  their own, private until they make one **public**; the *Public* tab shows everyone's public ones (each user sees
  only the works of the libraries they may open). Works and books whose library folder is unavailable for a while
  stay in them (counted as unavailable) and are back when the folder is; a library folder that suddenly has no
  book files at all (an unmounted drive) isn't treated as emptied: nothing is removed.
- **Backup and restore** (Server settings): every setting in one JSON file — server settings (not API keys),
  libraries, folder metadata sources, collections and read lists, edits made by hand on works and books, the
  external catalog's sources (not their saved cookies), merges and templates, download jobs. Import adds and
  updates by id, or replaces the sections you tick; edits of works not scanned yet are applied when the scan
  finds them. Users, reading progress and anything scans/crawls/downloads rebuild are not in it.
  Administrators create and edit them; everyone sees the parts they have access to.
- **Users**: per-user library access (all libraries, or only some). Downloads of the original files.

**Formats:** CBZ/ZIP (JPEG, PNG, WebP, GIF, AVIF, BMP pages) and PDF. CBR/RAR, CB7 and EPUB are
skipped and counted in the scan report. PDFs are drawn with pdf.js, which the browser downloads from
cdnjs the first time a PDF is opened (if that's blocked, the PDF can still be opened in the browser's
own viewer). Covers are the first page of each book at full size, cached by the browser.

```
npm start      # prints the addresses to open, e.g. http://192.168.1.20:3000
```

The server listens on all network interfaces, so any device on the network can open it at
`http://<server-ip>:3000`. Set `HOST=127.0.0.1` to allow only the machine itself.

## First run and users

There is no default account. The first time anyone opens the app, it shows **Create the first user**,
and that account becomes the **administrator**. Do this right after installing: until then, anyone
who can reach the server could claim it.

Accounts are stored on the server, so the same account works from every device.

- **Administrators** see **Users** in the sidebar (or account menu → *Manage users*), where they can
  add users, edit names and emails, change roles, reset passwords, turn accounts on or off, and delete them.
  They're also the only ones who can see the **Updates** page.
- **Users** can edit their own profile, photo, appearance and language, and change their own password.
- There must always be at least one active administrator, and nobody can delete, disable or demote themselves.
- **Sign-up** is off by default. An administrator can turn on *Let people create their own accounts*
  on the Users page; new accounts get the User role.
- Disabling a user, deleting them or resetting their password signs them out everywhere right away.
  Changing your own password signs you out on your other devices.

### Adding comics

Sign in as an administrator → **Manage libraries** → **Add library**, give it a name and a folder
(type the path or use **Browse** to pick it on the server). A layout like this works well:

```
/srv/comics/                 ← library folder
  Saga/                      ← series
    Saga 001.cbz             ← books (sorted naturally: 2 before 10)
    Saga 002.cbz
  One Piece/
    Volume 01.cbz
  Watchmen.cbz               ← one-shot (a book directly in the library folder)
```

**One-shots.** Every book file directly in the library folder is its own work, named after the book (its
`ComicInfo.xml` title, else the file name). It's listed in the library like any other work (labeled
*One-shot*) and opens a work page with its single book. Loose files are never grouped together. In the
library's settings you can name one **extra one-shots folder** inside the library (e.g. `One-shots`) whose
files are shown as individual works too. Changing it rescans the library; reading progress is kept.

**Versions of a work.** When you keep several versions of the same work, name the folders with a suffix in
parentheses or brackets: `One Piece`, `One Piece (Colored)`, `One Piece (Raw)`, `One Piece (Uncensored)`,
`One Piece (Animated)`. They're combined into one work "One Piece" (one card, "2 versions"). **The versions share
the work's title, metadata and cover** (those of the main version: Regular first, then Colored, Raw, Uncensored,
Animated); editing, *Identify* and metadata lookups apply to it. Only the chapter list changes: the page has a
tab per version **over the chapters/books**, and a version other than Regular gets a colored tag after the title
(*Colored*, *Raw*, *Uncensored*, *Animated*). Reading progress is each version's own.
- Grouping uses the **folder (or one-shot file) name**, so it works even if `ComicInfo.xml` inside the
  versions names them differently. Versions may also live in **different libraries**; a user only sees the
  versions in libraries they can access.
- Recognized suffixes (any case): Regular/Normal/Original, Colored/Coloured/Color/Full Color, Raw,
  Uncensored/Uncen, Animated/Motion. Anything else, like `(2019)`, stays part of the name.
- Two folders with the same name *and* the same version (two Regular `One Piece` folders) are not merged; the
  second gets its own card. If a version is detected wrongly, an administrator can set it in the series' **Edit** dialog.

```
/srv/comics/
  One Piece/                 ← "Regular" tab
  One Piece (Colored)/       ← "Colored" tab
  One Piece [Raw]/           ← "Raw" tab
```

**Three kinds of scan.** Every scan saves what it saw (each folder's modification time and each file's size
and date) in `data/scan-index/<library>.json`, so later scans only do what's needed:

| Scan | When | What it does |
| --- | --- | --- |
| **Quick scan** | at startup, on the schedule (and future file-change triggers) | Looks only into folders whose modification time changed since the last scan; files in unchanged folders aren't even checked. Opens only new and changed files. |
| **Scan changes** | the *Scan changes* button; after changing the one-shots folder | Checks every file's size and date; opens only new and changed files. Catches files rewritten in place without their folder changing. |
| **Full scan** | the first scan of a library, a new library folder, the *Full scan* button | Opens and reads every file again. |

Adding, removing or renaming files changes their folder's modification time, so quick scans find them. A file
rewritten in place may not change its folder's date on every file system (NTFS does), so use *Scan changes*
if a modified file isn't picked up. The library card says which kind of scan ran last, why (at startup,
scheduled, requested…) and, for quick scans, how many folders were unchanged.

**Scanning runs in its own processes: the scan service.** Walking folders and opening archives happens in a
pool of Node processes with the lowest CPU priority, started when a scan begins and closed a few seconds after
the last one ends (no idle processes; `THOTH_WORKER_IDLE_MS` sets the wait, default 10000), so browsing and reading stay fast during
big scans. A scan lists the library's files in one process, then spreads the new/changed files over all of
them in small batches, each process reading several files at once. Libraries are scanned one at a time
(others show *Waiting…*). If the processes can't be started, scans run inside the server instead; set
`THOTH_SCAN_IN_PROCESS=1` to force that.

**Server settings page (administrators)** — settings for this server, saved in `data/config.json`:

| Setting | Default | What it does |
| --- | --- | --- |
| Scan processes | CPU cores − 1, up to 4 | Processes reading files in parallel. More = faster on multi-core servers (~40 MB memory each, only while scanning). As many libraries are scanned at the same time (each lists its folders on its own process, and every process helps read files), e.g. at start-up. Changing it during a scan restarts the scan with the new number. |
| Files at once per process | 4 | Files each process reads at the same time. Higher helps fast disks and network storage; lower is gentler on slow disks. |
| Works looked up at once | 3 | Metadata lookups running in parallel (1–8). Each site still gets a pause between requests. Only the sites turned on for the work's library are asked (a site turned off is skipped even if an entry was picked there with *Identify*), and each work's line in the task's log says where its time went: the sites asked, the slowest one, folder sources and covers. |
| Sources crawled at once | 2 | External catalog crawls running at the same time (1–8), each its own process; others wait in line. |
| Keep task logs (days) | 30 | Each task's log file (Logs page) is deleted after this many days; checked every hour. |
| Works read at once per crawl | 3 | Works one crawl reads at the same time (1–8), for sources without their own *Works at once*; also the requests to the site in progress at once. Each pauses before its next request, and a site whose robots.txt sets a `Crawl-delay` gets one request at a time. |
| Comic Vine API key | — | Needed to use Comic Vine. Saved on the server, never shown again (only "Saved"). |
| Google Books API key | — | Optional; without one Google Books allows very few lookups. |

**Tasks tab (Processes page).** Everything the server does in the background is a **task**: library scans,
metadata lookups, file jobs, catalog crawls, download runs, chapter compare, the catalog's automatic merges and
the preparing of its lists, covers read ahead (the library's, and the catalog's fetched ahead after crawls) and
deleting old logs. The running ones show their progress bar and time left, *Show output* (the end of their log,
live), *Stop* where it can be stopped (crawls, downloads, chapter compare, catalog covers read ahead), and the
ones that ended lately their result.

**Requests tab (Processes page).** Every request made to the server, by any user, newest first: when, who (or "not
signed in"), the address, the answer, how long it took, when the answer began (first byte), how much was sent and
how many steps it had. By default they're **grouped by page** (*Group by page*, on): one row per page looked at —
its address in the app (`#series/…`), or *Opening the app* — with every request it made, its covers and thumbnails
and the app's own files included (the app tells the server which page it is on; a browser's other requests go with
the page it shows), how long the server was busy for it, from its first request to its last, the slowest and the
size. Opening a page shows its requests on one timeline, each opening its own steps; a request's page says which
page it was *Part of*. Filters: text in the address or user, user, API or app files, kind of answer (success,
refused, server error, cut off…), at least a duration; newest or slowest first; *Live* (every 3 s); *Pause
recording*, *Clear*. At the top: the average, 95% and slowest of what's kept, and how long the server was
**blocked** (busy with one thing while every other request waited). Opening a request shows **its steps** as a
timeline: what the server did for it — the API route, every library, catalog, download, metadata, file-job and
sign-in function it called, each cache process it asked (*cache Works: get*), encoding and compressing the answer —
nested, each with when it ran within the request, its time, its **own time** (without the steps inside it), and,
when repeated, how many times and the slowest; *Where the time went* adds up the own times by step, largest first.
**By route** totals every route since the start (ids in addresses as `:id`): requests, average, median, 95%,
slowest (opens that request), total time and errors, sorted by total time — what costs the server most first —
and, opened, which steps take its time (share, average per request, times per request). Kept in the server's
memory only (the last 2000; `THOTH_REQUEST_LOG_SIZE`, 0 = off), forgotten on restart; nothing of a request's body
is kept, and query values that may be secret (`password`, `token`, `apiKey`…) are shown as `•••`. Administrators
only; the page's own requests aren't listed.

**All processes (Processes page, first tile).** Every process Thoth is running right now in one table: the web
server, its supervisor, each library scan worker, each cache, the catalog's helper process, each crawl, each
download run and the file-jobs process, with what it's working on, its process ID, how long it's been running,
memory, CPU time and busy/idle. A row links to where it's managed.
Each task writes its own **log file** (data/logs/); the **Logs** tab lists them by kind, shows one
(live while it runs) and downloads it. Logs are deleted after *Keep task logs* days (Server settings).

**Processes page (administrators).** Its tiles are all the same width (tiles in a row share their height). Shows the web server, the scan service, the metadata lookups, file
management jobs (their queue, what the running job is doing, and a process that exists only while jobs run),
the **catalog crawls** (each its own process, how many at once) and the **caches** (pages, covers, works and
search, each its own process: sizes, answers from the cache, covers read ahead):
process ID, uptime, memory, CPU time, what's being scanned or looked up and what's waiting. Scans and
metadata batches show a **progress bar with the time left**, estimated from the speed so far (scans: finding
files → reading new/changed files *x of y* → saving; metadata: works done of the batch, and which site each
work is being checked on). Manage libraries shows the same bar on a library being scanned.
- **Scan service: Start / Stop / Restart.** Stopping cancels the scan in progress (it starts over later);
  scans requested while stopped wait in line. A stopped service stays stopped across server restarts until
  you start it. If the service crashes it restarts by itself, and gives up after 3 crashes in a minute.
- **Restart server** always works: `npm start` / `node server.js` runs a tiny built-in supervisor that
  starts the real server as a child process and starts it again when asked (see
  [Restarts](#restarts-are-automatic)).
- When the server code on disk is newer than the running server (after a `git pull`), administrators see
  a notice asking to restart.

### Online metadata

Like Jellyfin's metadata fetchers, Thoth looks each work up on metadata sites and fills in what the files
don't say. Each library has its own **metadata sources** (Manage libraries → *Edit*): tick the ones to use and
order them with the arrows.

| Source | Good for | Key |
| --- | --- | --- |
| AniList | Manga, manhwa, manhua, light novels | — |
| MangaDex | Manga, manhwa, manhua, webcomics | — |
| MangaUpdates | Manga, manhwa, manhua, novels | — |
| Kitsu | Manga, manhwa, manhua, novels | — |
| MyAnimeList (via Jikan) | Manga, manhwa, manhua, novels | — |
| Open Library | Books, novels, comics | — |
| Google Books | Books, novels, comics | optional (off by default) |
| Comic Vine | Western comics | required (off by default) |
| External catalog | Works the catalog crawled from your sites | — (off by default) |

- **External catalog as a source.** Turned on for a library, each work takes the metadata (titles, summary,
  people, genres, status, type, year, cover) of the catalog work it's matched with — the same match the catalog
  shows as "Your library has it" (a site link first, else titles; *Not this work* is respected). It isn't searched
  by title; the Identify dialog can search the catalog and pick a work by hand. Nothing is asked of the sites:
  the crawled data is used, and the cover saved while crawling.

- **How results are combined.** For each work, the enabled sources are asked in order with the work's title
  (the folder name without its version suffix). Results are compared with **all** the titles the work is known
  by (its alternative titles from your edits, folder-source JSON, `ComicInfo.xml` or an earlier match) and the best
  comparison counts; if the main title finds nothing, the site is searched again with up to two alternative titles. A result counts only if its title (or an alternative title)
  is a close match; the publication year from the books breaks ties. Every enabled source is asked. The **first**
  good match fills each field (summary, status, year, type, publisher, authors, rating, cover, reading direction,
  age rating); later sources only fill fields still empty. **Genres, tags and alternative titles are combined**
  from every source: what one site has and another doesn't is added. **Genres** (Action, Romance, …) are kept
  apart from **tags** (themes like *Time Travel*), both from the sites and from `ComicInfo.xml` (`<Genre>` vs
  `<Tags>`).
- **One name per genre/tag.** Different spellings and synonyms become one name everywhere (sites, files, folder
  sources, filters): *Sci Fi*, *SciFi*, *Science Fiction* → **Sci-Fi**; *Shonen* → *Shounen*; *Humor* →
  *Comedy*; *Yaoi*/*BL* → *Boys' Love*; case, accents, spaces, dashes and plurals (*Pirates* = *Pirate*) don't
  matter. A genre isn't repeated as a tag. Filtering by any spelling finds the same works. The list of known
  synonyms is in `library/metadata/terms.js`.
- **What wins.** Your edits (series *Edit*) > folder sources > the files' `ComicInfo.xml` > online metadata.
  Genres and tags are the exception: those of every source are combined (your edited list replaces them). Titles always stay
  the library's, so versions keep grouping and works stay recognizable.
- **When.** With *Fetch metadata automatically* on (default), works that were never looked up are queued
  after each scan. Each library's card has **Update metadata** (the delta: only works never looked up, works
  whose files changed since their last check, matched works missing a cover, and works not checked for 30 days)
  and **Refresh all metadata** (every work again). A check that finds the same data doesn't mark the work as
  updated (so "Recently updated" only shows real changes). Every
  work page has **Refresh metadata**, **Identify** (search the sites and pick the right match, one per site; it
  searches the online sites enabled for the work's library in *Manage libraries*, and the checkboxes under the
  search box add or remove any sites — *This library's sources*, *All*, *None* — searching again as you tick them;
  you can pick several sites at once, e.g. AniList *and* Kitsu, which then runs **in the background as a task**
  (Processes → Tasks) while you keep using the app, and the page updates when it's done — the sites are asked at
  the same time, each for at most 45 s (one that doesn't answer is left out this time, and its log says so), and
  if the work was being looked up already, Identify waits for that and then uses your picks. **Identify replaces a
  wrong identification**: the dialog shows what the work is matched with now, and your picks replace it — the
  sites you don't pick are searched again with the picked work's titles (not sent back to their old entries by
  the old match's addresses, nor searched with its alternative titles), and the old cover, links, titles and
  summary go with it. Tick *Keep the current matches of the sites I don't pick* to add a site instead; the picks stick for
  future refreshes, and they're kept even while the work's folder is unavailable: when a scan doesn't find a
  folder, the work's Identify picks, edits, fetched metadata and cover are set aside for up to 180 days and given
  back as soon as a scan finds it again, with nothing looked up again) and
  **Clear metadata**. *Update metadata* (and *Refresh all*) first re-matches the library's folder-source JSON
  files, so fixed or new JSON files are picked up right away.
- **Links.** A work keeps the web addresses of its matches and shows one line per source on its page
  (*Metadata from: AniList*, *Kitsu*, *example.org*; each name opens its page). They also come from folder-source JSON (`url`, `urls`, `link`, `links`,
  `source`, `sources`, `web`) and can be edited (Edit → Links, one per line; your list replaces the others,
  empty brings them back). A link to a known site (AniList, MangaDex, MangaUpdates, Kitsu, MyAnimeList, Open
  Library, Google Books, Comic Vine) is used as an exact match: that entry is read directly, without searching.
- **Covers from links.** The cover picker offers the cover of every linked site entry and, for any other page,
  the image it publishes for sharing (`og:image`). Pages on this machine or the local network are never fetched.
- **Every matched site's cover is downloaded** when a work is matched (*Work 1* matched on AniList and Kitsu →
  both covers are on the server, `data/covers/candidates/`); works matched earlier get theirs from a background
  task after startup. The cover picker shows them from those copies, at once.
- **The cover picker** (Edit → Cover) shows the covers it already knows at once. It searches the online sites for
  more only when that's due (once a week per work) or when asked (*Search the sites again*), for a few seconds at
  most: a site that's slow or busy with other lookups is skipped rather than waited for. Previews that a site doesn't
  send in time show *Not available* instead of loading forever.
- **Covers** are downloaded as part of every metadata check (from the first source that has one; if that
  image fails, the next source's) and stored in `data/covers/`. Per library: show them only when the files
  have no cover page (default, e.g. PDFs), always, or never (never = not downloaded). Per work (Edit → Cover):
  library setting, first page, or downloaded cover. *Update metadata* also downloads covers still missing for
  matched works. The work page says where its cover came from. A work whose cover doesn't come from metadata uses
  the image named `cover` in its folder (`cover.jpg`, `cover.webp`, `Cover.png`…) when there is one, before its
  first page; the next scan picks up a new or changed one. The Edit dialog's cover picker offers it too (*Folder
  image*), so a work can use it even when it has a downloaded cover.
- **Rate limits.** Lookups run inside the web server, several works at once (Server settings, default 3), with
  a pause between requests to the same site and automatic retries when a site says "too many requests" (and one
  retry when a connection fails). A big
  library takes a while the first time; the Processes page shows progress and time left.
- **Privacy.** Only work titles (and, for Identify, what you type) are sent to the metadata sites, with a
  generic user agent. Nothing about your users or server is sent. Turn off every source of a library to keep
  it fully offline.
- Works can be filtered by **type** on library pages.

### Metadata sources page and folder sources

**Metadata sources** (sidebar, administrators) lists every source: the online sites (with whether their API
key is set, which libraries use them and a *Try* search to see what a site answers) and your **folder
sources**.

A **folder source** is a folder of JSON files you keep, matched to your files by name, e.g. `11.json` →
`11.cbz`. Add one with *Add folder source*: a name, the folder (type it or *Browse*), and how to match:

| Match | JSON file | Describes |
| --- | --- | --- |
| **Same structure as the library** (default) | `One Piece.json` or `One Piece/series.json` | the work in the folder `One Piece/` |
| | `One Piece/11.json` | the book `One Piece/11.cbz` (or `.zip`, `.pdf`) |
| **By file name** | `11.json` anywhere in the folder | every book named `11.<ext>` (in any work!) |
| | `One Piece.json` anywhere | the work whose folder is `One Piece` |

- The folder can be the **library folder itself**: JSON files next to the comics (`One Piece/11.json` beside
  `One Piece/11.cbz`).
- A one-shot (a book file directly in the library) uses one JSON for the work and its book (`Short.json`).
- **Covers:** an image named like the work's JSON (`One Piece.jpg`/`.png`/`.webp`), or the JSON's `"cover"`
  (a path inside the folder). Shown according to the library's/work's cover setting.
- **JSON keys** (any case; ComicInfo names like `Summary`, `Genre`, `Writer` work too):
  - `title`: a text, or a **list** whose first entry is the main title and the rest alternative titles
    (`"title": ["One Piece", "ワンピース", "OP"]`). For a work, the main title is shown as its title (versions
    still group by folder name).
  - `tags`, `genres`: lists (or comma-separated text).
  - `artists` (list → artists), `writers`/`authors` (list of names or `{name, role}`), or single `writer`,
    `artist`, `penciller`, `colorist`, `letterer`, `editor`.
  - books also: `number` (or `chapter`, `issue`, `volume`), `summary`, `date`/`releaseDate`;
    works also: `summary`, `status` (ongoing/completed/hiatus/cancelled), `type` (manga, manhwa, …), `year`,
    `publisher`, `rating` (0–10 or 0–100), `ageRating`, `readingDirection` (rtl/ltr/continuous),
    `altTitles`, `sortTitle`, `cover`, `url`/`links` (web addresses, see *Links* above). Other keys are ignored.
- **Unreadable JSON files are ignored** (they're listed in *Check matches*); with two files of the same name, a
  broken one never hides a good one.
- **In memory:** a source's JSON files are read once and kept in memory (parsed); later runs only re-read
  files whose size or date changed, and matching works and books against them never touches the disk.
- **Precedence:** your edits > folder sources > `ComicInfo.xml` > online sites. Several folder sources:
  the first in the library's order fills each field. Folder sources always come before online sites.
- **When it's read:** after every scan (new chapters get their JSON right away), on *Refresh metadata*, and
  with *Apply now*. Nothing goes over the network.
- **Check matches** shows, per library, how many works and books a source matches (with examples), JSON files
  that match nothing, names used by several files (by-name matching) and files that aren't valid JSON.
- Each library can turn a folder source off (Manage libraries → Edit). Deleting a source removes its data
  from works and books; the JSON files themselves are never changed.

### Restarts are automatic

`npm start` (and the Docker image and systemd service, which run the same command) starts a small
supervisor process that runs the real server as a child. After an update that changes server code, the
server exits with a "restart me" code and the supervisor starts the new code within a second; open pages
reload on their own. **Restart server** on the Processes page does the same. If the server crashes, the
supervisor starts it again (it gives up after 5 crashes in a minute, so a broken install doesn't loop
forever; systemd/Docker then take over). Stopping the supervisor (Ctrl+C, `systemctl stop`, `docker stop`)
stops the server cleanly. `THOTH_NO_SUPERVISOR=1` runs the server without it.

The library page shows scan results: new/changed/removed books, files skipped for unsupported formats,
and books that couldn't be opened. Removing a library from Thoth never deletes files.

**Locked out?** If no administrator can sign in, stop the server, delete `data/users.json` (this removes
all accounts) and start it again to get the *Create the first user* screen back.

### Where data is stored

`data/` (or `THOTH_DATA_DIR`) holds `users.json` (password hashes use scrypt), `sessions.json`,
`settings.json`, `library.json` (libraries, series, books, metadata edits, collections, read lists) and
`progress.json` (reading progress), `config.json` (server settings and metadata API keys) and `covers/`
(downloaded metadata covers). Back this folder up; your comic files are never stored there. It's never served to browsers, never committed to git, never
copied into the container image, and never touched by updates. Sessions are HttpOnly cookies that last
30 days. After 10 failed sign-ins from one address, sign-in is blocked for that address for 15 minutes.

`data/catalog-covers/` keeps the covers of the external catalog's works for good (fetched once, kept through
clean crawls, deleted only with their source).

`data/cache/` holds caches that can always be rebuilt (deleting it is safe): work covers (`thumbs/`), catalog
source icons (`catalog-covers/`) and **snapshots** (`snapshots/`) of the caches that otherwise live in memory: Pages,
Works, Search and Catalog works. Each saves what it keeps every 5 minutes while it's used, before its process closes
when idle, and when the server stops; when it starts again it takes it back at once, so after a restart the first
pages, lists and searches are answered without being built again. Saved answers are only used while the data is
exactly what they were built from (a fingerprint of the library, reading progress, settings and users — and the
catalog's crawled files); otherwise they're ignored and built again. The Processes page shows, per cache, what it
saved and what it took back. (`THOTH_CACHE_SNAPSHOTS=0` turns snapshots off.)

**What's cached for smooth browsing:**
- *The app's own files* (pages, scripts, styles, translations, icons): kept in the server's memory, compressed once
  (gzip: the translations go from ~510 KB to ~135 KB), each with an ETag. Browsers check them on every load and get
  a tiny *304 Not Modified* while they're unchanged; an update is picked up at once.
- *Lists of works* (library and catalog) and their filters, work pages and Home: the Works and Catalog works caches
  (ready answers, until the data changes). Big answers (over 16 KB) are sent compressed.
- *The Merge tab's lists* (suggestions, saved merges, corrections) also come from the Catalog works cache. What
  the suggestions are worked out from (titles, links, names a letter apart, covers that look alike, certainties) is
  kept until the crawled works themselves change, so merging or dismissing a suggestion, or changing a filter, is
  quick (with 50,000 catalog works: ~1 s → a few ms). After every crawl, and 15 s after the server starts
  (`THOTH_CATALOG_LISTS_DELAY_MS`), the catalog's works and the suggestions are prepared in the background, so the
  first look at the catalog or the Merge tab doesn't wait.
- *Images*: library covers (Covers), reader pages (Pages), catalog covers and site icons (Catalog thumbnails; work
  covers saved on disk while crawling); browsers keep them for a week.
- *Search*: an index of the library and of the catalog (Search).

**Many users and tabs at once:** saving one work (a metadata lookup, an edit) or someone's reading progress doesn't
make the catalog be worked out again: its cached answers stay valid unless what it shows of the library changed
(which works the library has, their titles). With 60,000 catalog works, 3,000 library works, 8 tabs opening work
pages and saves going on, a work page answers in about 25 ms (it used to take several seconds, growing to minutes
with bigger catalogs). While a site is being crawled, its newly found works are taken into the catalog every 2
minutes (`THOTH_CATALOG_RELOAD_MS`) and at once when the crawl ends. Tabs in the background stop checking for
progress (scans, crawls, downloads, tasks) until they're shown again.
One user's reading progress only renews that user's cached library answers, not everyone's. Cache processes stay
open (set `THOTH_CACHE_IDLE_MINUTES` to close them after that many idle minutes), so pages don't wait for a cache to
start and reload. *Load more* in the catalog never shows a work twice: if works were merged (or a crawl changed the
list) since the page was read, the list is read again from the start.

## Run in a container (recommended for headless servers)

Needs Docker with the Compose plugin. Docker restarts the container on server boot
(Docker itself must be enabled at boot: `sudo systemctl enable docker`).

```bash
git clone https://github.com/ChonaCio/Thoth.git && cd Thoth
cp .env.example .env          # set THOTH_MEDIA_DIR to your comics folder, e.g. /srv/comics
docker compose up -d --build
```

Then open `http://<server-ip>:3000` from any device, create the first user, and add a library with the
folder **`/media`** (your `THOTH_MEDIA_DIR`, mounted read-only) or a subfolder of it. To use several
folders, mount more volumes in `docker-compose.yml` (e.g. `- /mnt/manga:/manga:ro`) and add each as a library. The address the container prints in its log
is its internal Docker IP; use the server's own IP instead (`hostname -I`).

| Task | Command |
| --- | --- |
| Logs | `docker compose logs -f` |
| Status / health | `docker compose ps` |
| Restart (after editing `.env`) | `docker compose up -d` |
| Stop | `docker compose down` |
| Back up accounts | `docker compose cp thoth:/app/data ./thoth-data-backup` |
| Reset everything (drops installed updates **and all accounts**) | `docker compose down -v && docker compose up -d --build` |

The app files and the `data/` folder live in the `thoth-app` volume, so accounts and updates installed
from the Updates page survive restarts and container re-creation. When an update changes the server code, the built-in
supervisor restarts the server inside the container with the new code. Because the volume keeps the files, rebuilding the
image alone does not change the running code; install updates from the Updates page instead.

Without Compose:

```bash
docker build -t thoth .
docker run -d --name thoth --restart unless-stopped -p 3000:3000 \
  -v thoth-app:/app -v /srv/comics:/media:ro thoth
```

### File management (renaming, deleting duplicates, merging works)

**File management** (sidebar, administrators) has three tabs: *Rename files*, *Work folders* and *Merge works*.

**Rename files** checks a library, or all of them, for book files whose names don't
follow the usual format and suggests new names:

| Now | Suggested |
| --- | --- |
| `chapter-0.cbz` | `Chapter 0.cbz` |
| `chapter-1.1.cbz` | `Chapter 1.1.cbz` |
| `chapter-1x1.cbz` | `Chapter 1.1.cbz` |
| `Chapter 001.cbz` | `Chapter 1.cbz` |
| `chapter-83-the-end.cbz` | `Chapter 83 - The End.cbz` |
| `chapter-1-chapter name.cbz` | `Chapter 1 - Chapter Name.cbz` |
| `ch_12_the_end.cbz` / `Ch 12.cbz` | `Chapter 12 - The End.cbz` / `Chapter 12.cbz` |
| `vol.3.cbz`, `ep-4.pdf`, `iss_5.cbz` | `Volume 3.cbz`, `Episode 4.pdf`, `Issue 5.cbz` |

Names starting with chapter/chap/ch/c, volume/vol/v, episode/ep or issue + a number (`1`, `1.1`, `1x1`),
optionally followed by a name, get the word capitalized and spelled out and the name in title case; anything
else is left alone. Numbers lose leading zeros (`007` → `7`) and an `x` between numbers becomes a point
(`1x1` → `1.1`). In a file name without spaces the dashes are spaces (`the-end` → `The End`); a name that has
spaces keeps its dashes (`Chapter 5 - Spider-Man`). A change of **capitalization alone isn't proposed**
(`chapter 5.cbz` stays).

**Missing decimal points.** Each work's chapter numbers are compared with each other: a number far past the rest
that, with its last digit as a decimal, falls inside the run, next to a chapter the work has, on a number it
doesn't have, is suggested (`Chapter 505` in a work with chapters 1–70 → `Chapter 50.5`). These are guesses:
shown with the reason, **never selected** until you tick them (*Select all* leaves them out).

**Names that clash.** When the new name is taken, or two files would get it, the row lists **every file involved**:
pages, size, date, how many readers have progress in it, and a mark when two look like the same chapter twice
(same pages and size); the one with the most pages is in bold. Each file can be deleted from there. The list is grouped by work; pick what to rename (all proposals are selected at first) and
click *Rename selected*. Proposals whose new name already exists, or that two files would share, are shown
but never applied.

Renaming keeps everything attached to the book: reading progress and read lists move to the new name, and with
*Also rename matching JSON files of folder sources* (on by default) `chapter-1.json` becomes `Chapter 1.json` so
it still matches.

**Deleting duplicates.** When a file's new name is already taken by another file (*name exists*), the row shows
both files (pages and size) and offers **Delete this file** or **Keep this one** (the other is deleted and this
one renamed). A bar above the list does it for all of them at once: delete those files (keep the existing ones)
or delete the existing ones (rename these). Deleting can't be undone and always asks first; reading progress
and read-list entries of a deleted file go with it.

**Merging works.** *Merge works* moves the chapters the kept work doesn't have yet into its folder, so the works
become one (reading progress and read lists follow the files; emptied folders are removed). The kept work gains
the other works' titles it doesn't have (their main and alternative titles) as **alternative titles**, and when
one of them is in English and the kept one's title isn't, the English one becomes its title (unless you set the
title by hand). A chapter it already
has is a **repeat** and isn't moved: same file name, or the same chapter (`chapter-2.cbz` = `Chapter 2.cbz` =
`Chapter 2 - Title.cbz`, also by the number in the book's own metadata). Tick *Delete the other folders when done*
to delete the other works' folders after the merge, with the repeats and anything else left in them (never the
library folder, nor a folder that holds the kept work). **Versions stay apart:** each version's chapters go to
the kept work's folder of the same version (Regular into Regular, Colored into Colored…), so they're never taken
for repeats of another version's. A work picked as a whole brings its other versions along; a version the kept
work hasn't got gets its own folder next to it (`Title (Colored)`, with the merged folder's `cover.*`). A version
of the kept work itself picked into the merge is left as it is. A folder named with a bare version word (`Title
Colored`, `Title Raw`: a work of its own for the library, which only reads versions in brackets) is merged in as
that version too. The merged works' catalog matches (by link, by hand or by any of their titles — the kept work
keeps one title, the others become alternative titles) and the download jobs' records follow the chapters, so
downloads keep going to the kept work's folders (a job also finds the folder its chapters were downloaded into
when nothing else matches). It **suggests** merges when the
metadata says two works are the same: matched to the same entry of a metadata site, sharing a link, or sharing
a title (main or alternative). Different versions (Colored, Raw…) are never suggested: they're already shown
as versions of one work. *Not the same* hides a suggestion for good. *Merge works by hand* finds any works by
title or folder to merge them.

**Combining one-shots into one work.** One-shots (single files, each its own work) can become one work with
each of them as a chapter: add two or more one-shots of the same library to *Merge works by hand* (or select them
on the Library page and press *Merge…*), put them in order with the arrows, and press **Combine N one-shots into
a new work…**. You pick the new folder's name (proposed from the words their titles share) and, optionally, a
title. The files move into that new folder in the library's folder, numbered 1, 2, 3… in the order listed (kept
as each chapter's number, whatever the file names say), and each chapter keeps the one-shot's title. Reading
progress, read lists and collections follow; the one-shots' own entries go. A folder name that already exists
is refused (merge into that work instead).

**Work folders.** Proposes renaming work folders the way downloads name them: the work's title (as shown, with
metadata and edits), then its version in brackets — `Title`, `Title (Colored)`, `Title (Raw, Uncensored)` (from
the work's edition, else the markers in the folder name, e.g. `title [Colored]` → `title (Colored)`). Folders
whose name would stay the same or only change capital letters aren't listed; a name another folder already has,
or that two works would get, is shown but can't be applied. Renaming keeps everything attached to the work:
edits, metadata, covers, reading progress, collections, read lists and download records; folder-source files
named after the folder are renamed too.

**When the list is behind the disk.** After renaming, deleting or merging, every file of the library is checked
(not a quick scan): some disks and mounts (Docker bind mounts, network shares, FAT/exFAT drives) don't update a
folder's date reliably, and a quick scan trusting it would bring old file names back, so the same renames would be
proposed again. Checking also looks for each proposed file on disk: one that already has its new name isn't
proposed, and that library's files are re-checked so the list catches up.

**Large batches.** Renaming, deleting and merging are background **jobs**: *Rename selected* answers at once and the page shows the
job's progress (you can leave and come back). Jobs wait in a queue and run one at a time; each goes through its
files in chunks of 200, handed to a separate low-priority process (started for the queue, closed when it's
empty), and the server keeps answering between chunks. The list shows the first 2000 proposals (the counts
cover all); *Select all* renames every proposal, also those not listed, except the ones you untick, so even
hundreds of thousands of files take one click. The naming-rule examples on the page are produced by the rules
themselves. A quick scan runs afterwards to put chapters in order. Files the server may not rename
(read-only library folders) are reported.

A job says what it is doing: waiting for the job before it, reading a folder source (to find the JSON files
to rename along — a big one takes a while after a restart), checking the proposals, then the file it is on.
A file **in use by another program** (a reader, an antivirus scan, a sync tool) is tried again for a moment,
then reported as *in use by another program (locked)* and the job goes on with the rest. When the disk
doesn't answer at all (a network drive gone), the page says for how long; after 2 minutes
(THOTH_RENAME_STALL_MS) that file is reported *the disk stopped answering*, the rename process is restarted
and the job continues.

### Editing a work

The work's *Edit* dialog opens with its **current values**, wherever they come from (its own edits, a folder
source, `ComicInfo.xml`, the matched online metadata, or its books for year/authors), and each field says
where its value comes from. Only the fields you change are saved; the others keep following their source
(so later metadata updates still reach them). Clearing a field goes back to the automatic value. Editable:
title, sort title, alternative titles (one per line), summary, authors, year, status, publisher, type,
genres, tags, cover, reading mode, chapter layout and order, version.

**Cover**: the picker shows every image available for the work: *Automatic* (library setting), the first
page, the downloaded cover, the cover of **each** matched site (the sites not asked during the lookup are
searched when the picker opens), images in folder sources that belong to the work, and the current own cover.
**Upload image** adds your own (scaled to at most 1600 px in the browser). A picked or uploaded image is saved
as the work's own cover (`data/covers/custom-…`) and always used. Previews of site covers go through the
server, so the browser never contacts the metadata sites.

### External catalog (sites as sources)

**External catalog** (sidebar, administrators, with the other server tools) lists every work found on external
sites added as **sources**, with its metadata and chapter list.

- **Catalog tab:** search (titles, alternative titles, authors), filter by source, genre and *in my library / not
  in my library*, sort by title, recently updated or chapters. Works the library already has are marked (matched
  by the site's link, e.g. the same MangaDex entry, else by title). A work's page shows each source's chapter
  list (with links to the site) and, for a work you have, **the chapters your library doesn't have**. The other way
  round, a library work's page (for administrators) lists the catalog works matched with it under *Metadata from*,
  each linking to its catalog page (with its sites and chapter count; "matched by title" when it wasn't matched by a
  site's link). Ideally there is one: when several catalog works are matched with it (often the same work on
  different sites, not merged yet), a notice says so with **Show them in the catalog**, which opens the catalog
  showing only those works (`#catalog?only=key1,key2`; *Show all* goes back), ready to select and merge.
  A work **downloaded from the catalog** is matched with that catalog work as if by hand once its chapters are in
  the library. After that, another site's work is matched with it by title only when its main title is the
  library work's title: an alternative title one of them shares, or a title the metadata sites add, isn't enough.
  A novel and a comic of the same name are never matched by title.
  **Not this work** (on either page) removes a wrong match: that catalog work's sites are never
  matched with that library work again (the next way of matching is tried instead), so the catalog, its missing
  chapters and downloads no longer treat them as the same work. The library work's page lists them as *Not
  matched* with **Undo**; the choice is kept with the work's edits (backups, and a work whose folder comes back).
- **Library matches tab (administrators):** every catalog work ↔ library work match in one place, per version
  (a work's Colored version is matched with the library's Colored work). Three lists: **Matched** (each pair with
  how it was found: *by link*, *by title* — worth checking, a note says how many — or *by hand*), **Library works
  without a match**, and **Marked "Not this work"**; search, a library filter and (for matched) a *matched by*
  filter, and a filter by **number of matches**, either way: the library work's (how many catalog works are matched
  with it — the pairs then listed by library work, so they sit together) or the catalog work's (how many library
  works it's matched with): only one, two or more, exactly 2 or 3, 4 or more. A pair whose work has several matches
  shows how many, and a note offers to list the library works matched with several catalog works. Actions: **Confirm** a title match (kept even if a title changes later), **Change** it to another library
  work, **Not this work**, **Match…** a library work with a catalog work picked by search, and **Match again** for
  a removed pair. A match set by hand wins over the automatic ones; removing it gives the automatic match back (and
  marks that pair *Not this work*). Matches set by hand are kept with the work's edits, like *Not this work*.
- **Merge tab (administrators):** the same work found on several sites (or twice on one) can become one catalog
  entry: the main one's title, cover and summary, every site's chapters. **Certain matches are merged without
  asking**, after every crawl: the same MangaDex entry, or the same title *and* an author or another title in
  common (never two works of different kinds). Other likely matches (same title or alternative title) are
  **suggestions**, shown with each work's cover, other titles, authors, source and chapters to compare;
  *Not the same* hides one. The heading counts the suggestions left to decide and their works
  ("Suggested merges 12 (31)"). Each suggestion shows a **certainty** (most certain first): the same site entry is
  99%; the same title, a main title among the other's titles, titles in common or titles a letter apart start lower,
  and an author in common or the same year raise it while different authors, kinds or years lower it (a suggestion
  is as sure as its weakest work). Filter by certainty (70/80/90/95% or more) and by the number of works in the
  suggestion (2, 3, 4 or more). **Compare covers** (the *Covers* menu) marks each work *same cover* / *different
  cover* / *no cover* against the others in its suggestion, the same picture matching even when resized or
  recompressed by another site; *Same cover only* or *Different covers only* then shows just those suggestions.
  The comparison runs in your browser on the covers the server already serves.
  **Compare a chapter** (on a suggestion; *Compare chapters* for every suggestion the filters show, on every page,
  not compared yet) has the
  server open one chapter the works all have and compare its pages: the first chapter in common that opens on every
  site (a locked or missing one is skipped for the next, 3 at most), and only its middle pages (6 from one site,
  the pages around them on the other), each fingerprinted like covers, or matched byte for byte. A cover, credits
  or end page a site adds of its own doesn't matter: the pages are lined up at any shift. Works with the same pages
  (most of the ones compared) are **merged** ("Same pages in chapter N"); otherwise the suggestion shows *the pages
  are different* or *couldn't tell* (WebP/AVIF pages can only be matched byte for byte; a webtoon cut into strips
  differently doesn't line up). Only works whose chapters are read are compared (not MangaDex, not a site with
  chapters turned off). One suggestion at a time, at each site's pace and Access settings; nothing is unlocked.
  While it runs it's a **Chapter compare** task in Processes → Tasks: its progress, a log line for every pair
  compared and every merge, and *Stop* (the suggestions still waiting go back to not compared).
  A suggestion that grouped two works or more can be **split into several merges**
  (each work given its merge number, each merge its own main entry; the merges are then kept apart). Picking
  works never redraws the page; what to do is worked out when *Merge* is pressed.
- **Saved merges tab:** the **merged works** (marked *merged automatically* and why), searchable, where one source's
  entry can be **split off** (also from the work's page) or the whole group separated, and the other corrections
  (works kept apart, suggestions marked *not the same*) with *Undo*; works split apart are never merged
  automatically again. Both tabs can be **filtered by source** and by chapters. Works from a site whose chapters
  aren't read (MangaDex, or a source with chapters turned off) aren't compared by chapters: they show no chapter
  count and never count as "without chapters".
- **Merging by hand from the catalog:** *Select* on the Catalog tab turns the cards into checkboxes (once the
  toolbar is scrolled out of sight, a floating *Select* button in the bottom corner starts it from anywhere, also on
  the Library page); pick works,
  then *Merge…* asks which one is the main entry and merges them. The list isn't loaded again: the picked works
  stay locked ("Merging…") while it's done, then the merged work takes the place of the first of them, the others
  leave and the rest of the works move up into their places, everything already loaded kept (e.g. Work1 · Work2 ·
  Work3 · Work1 · Work4 · Work1 → Work1 · Work2 · Work3 · Work4). (The Library page has the same *Select*: its
  *Merge…* opens File management → Merge works with the picked works ready, to choose the one to keep.)
- **Adding a source: a name and the site's address, nothing else.** Thoth works out the rest, when the source is
  added and again at **every crawl** (so new sitemaps and changed addresses are picked up): it reads the site's
  **robots.txt** (its rules and the sitemaps it names) and looks for **every sitemap** at the usual places too
  (`/sitemap.xml`, `/sitemap_index.xml`, `/wp-sitemap.xml`…), reads the
  **sitemaps** (indexes followed, `.xml.gz` too) to learn the address pattern of work pages and chapter pages,
  reads the home page (icon, the Madara or MangaReader theme if it runs one) and one work page. The source's card
  says what was found. *Edit* → turning off *Detect the settings automatically* shows every setting to set by hand. Sources set up this way list their works from
  the **sitemaps**: a few requests instead of every list page. Every crawl keeps a **hash of each sitemap file**
  and a fingerprint of each work in it (its date and the chapter addresses listed under it); an *Update* skips
  sitemap files whose date in the index or whose content didn't change, and in a changed file reads only the
  works that are new or whose entries changed (the hashes are saved again after a crawl that finished). Sites without a known theme use the generic reader (title, cover and summary from the page's standard
  tags; chapters = links whose address matches the chapter pattern).
- **More filters and exports (Catalog tab):** *More filters* adds type, status, how many sites have a work (1, 2,
  3+), a site that **lacks** it, *updated today / this week / this month*, genres or tags a work **must have** or
  **must not have** (any spelling), and an author. Sort by most sites too. **List** view (cover, title, its sites as
  links, chapters, latest chapter, last update) or **Covers**; the choice is remembered. **CSV / JSON** export the
  filtered list (a link column per site); a work's page exports its combined chapter list the same way.
- **Grouping the same work:** titles also match with numbers written either way (*Three Title* = `3-title`,
  *Twenty-One Days* = *21 Days*, *Room 007* = *Room 7*), without a leading *The / A / An* (names of 8+ characters)
  and without bracketed extras (*(Official)*, *[Manhwa]*, *(2019)*). Works whose pages link to the **same entry on
  AniList, MyAnimeList, MangaUpdates, MangaDex, Kitsu or Anime-Planet** are merged automatically (a page linking to
  several entries of one site, like a recommendations list, doesn't count), and those links also match library
  series. **One site's copies of a work** (MangaNato lists some works more than once, one copy up to chapter 10,
  another up to 15) are merged automatically too when they have the same title and version and no different
  authors or years (*Copies of "…" on …*): one work with every chapter of both copies, the copy with more chapters
  as its main one. Copies that are really different works can be split off as usual. Titles a letter apart (*…Swordmaster's Revenge* / *…Swordmasters Revange*; 10+ characters, 2 letters from
  18, never different numbers) are **suggested** (*Similar names*). **Manual corrections** on the Merge tab lists
  works kept apart and suggestions marked *Not the same*, each with **Undo**.
- **Per source (wizard → Crawling):** a **blacklist** of genres or categories, tags and authors (one per line, any
  spelling: *Sci-Fi* = *Science Fiction*, *Doe, Jane* = *Jane Doe*; a work is judged by what all its sites say, and
  stays through other sites unless they block it too; the source's card says how many it hides), crawls **every N
  hours**, **Pause** (no scheduled crawls), *Check ongoing works for new chapters* (on: an update also re-reads
  ongoing works when they're due — half their usual gap between chapters, every 12 h to 7 days — since sitemaps
  seldom change when a chapter is added), and **Access** (below).
- **Complete chapter lists** (*Get the complete chapter list*, on by default): when a work page's list looks
  incomplete (it doesn't reach chapter 1, or has big gaps), the rest is read where the page's own script would get
  it: the source's **Full chapter list URL** (`{url}` `{slug}` `{id}` `{page}` `{skip}` `{take}` `{cursor}`), chapter
  data in the page (Next.js, Angular state, Inertia, JSON scripts), an address template in an attribute
  (`data-api-url="…/api/manga/__SLUG__/chapters"` filled from the page's `data-*` values) or built in an inline
  script, or the site's chapter API (`{api}/api/chapters?postId=…`). Paging is followed (next links, skip/take or
  offset/limit with a total, page/last_page, cursors); premium flags in the data are kept; each address's robots.txt
  applies.
- **Chapters:** release dates are read from what sites show ("5d ago", "about 1 month ago", "May 9", "hace 3 días")
  as real dates; a lone number that lost its decimal point (a *605* in a list running 1…70, between 61 and 60) is
  read as **60.5** when the evidence agrees (its neighbours, else its date; logged); sitemap dates that a large
  share of chapters carry (a bulk update) are ignored.
- **More fields and clean-up (wizard → Work page):** tags, type, release year, and the separator of the alternative
  titles; under each text field, **Clean up the values**: remove counts ("Adventure 999", "Action · 1.2k"), a label
  before the value ("Status: Ongoing"), keep only the element's own text, or remove a regular expression.
- **Site templates (Sources → From a template):** a source's complete settings for a known site, added in one step
  (no detection, no wizard): Qi Manga, Vortex Scans, MangaNato, Manta, WEBTOON, MangaDex, MangaPill and MangaKatana,
  each checked against the live site, plus engines for any site that runs them (Madara, MangaReader / Themesia,
  the MangaNato family: the site's address is asked for). A source added with the address of one of these sites
  gets its template automatically. **Save as template** on a source keeps how it reads its site (address, sitemaps,
  patterns, selectors, clean-up rules, clicks; never its schedule, limits, blacklist, cookies or headers);
  templates can be exported to a JSON file and imported in another Thoth. Selectors can also name a chapter row's
  **premium marker** (`chapterPremium`, e.g. a price), and authors given on one line ("A, B; C") are split.
- **Templates (wizard → Works list):** 26 layouts for known site engines and common structures (Madara, MangaStream
  / MangaReader and its list mode, FoOlSlide, Iken, FanFox, MangaTown, Mangakakalot, MangaBuddy, MangaPill, Bato,
  Genkan, paged catalogues, per-type pages, A–Z directories, latest feeds…) fill the listing and work-page fields.
  **Find a matching template** tries the likely ones on the site (those whose markers are on its home page first;
  a few requests each) and ranks them by works found and fields read. Listings can have more addresses (one per
  line), `{letter}` / `{LETTER}` (0-9, a … z) and `{a|b|c}` for one listing per value, a page limit, and a work
  address pattern that picks the work links.
- **Access (sites that answer 403):** *Automatic* (default) retries a 403 that isn't bot protection with what a
  visitor's browser sends anyway — the site's own cookies (its home page visited at most once an hour, when
  robots.txt allows), a Referer (the page, the site, the source's home page) — and your own **cookies and
  headers** for the site (optional, **write-only**: only their names are shown afterwards; never sent to other
  sites). What worked is remembered per host. Bot checks are never solved or worked around, bot-check cookies
  (`cf_clearance`, `datadome`…) are dropped, the user agent never changes, and identity headers (User-Agent, Sec-…,
  X-Forwarded-For…) can't be added. *Plain requests only* reports the 403 as is.
- **Politeness:** a robots.txt that answers a server error makes the site off-limits until it answers (RFC 9309);
  a 429 or 503 halves the requests at once to that site and doubles their spacing for 10 minutes; after 3 series
  pages in a row are refused (401/403/bot check), no more are requested and the works keep what the listing gave.
  Pages are read in the charset they declare, and titles a site sent already garbled ("CafÃ©") are repaired.
- **Clearing the catalog (Sources tab):** *Clear the catalog…* (type `CLEAR`) removes every crawled work, chapter
  list, manual merge and split, and the cached covers; the sources and their settings stay, and their next crawls
  are full ones.
- **Icons:** each source shows its site's own icon (the one its pages declare, else `/favicon.ico`).
- **Adding or editing a source is a wizard:** *Site* (a name and the address; *Detect settings* reads its robots.txt,
  sitemaps and pages; with automatic settings that's all it needs) → *Kind of site* → *Works list* → *Work page* →
  *Chapters* → *Crawling* → *Test and save* (steps that don't apply are skipped: a known theme needs no selectors).
  Every selector can be typed or **picked in a preview of the site**, like the browser's "select an element" tool:
  press *Pick* next to a setting, hover the page (the element under the pointer is outlined) and click it — the
  wizard writes a selector the crawler understands, outlines everything it matches and shows a sample (for a work
  in the list it finds the repeating block; link, title and cover are found inside it; genres, tags and authors
  match the others of **their own row only** — when links of several kinds share a box, only those leading to the
  same kind of page, e.g. `div.info a[href*="/genres/"]`, so the authors and tags next to the genres aren't taken
  as genres). When the rows are links themselves (`<a class="chapter">Chapter 3 <span>date</span></a>`
  one after another), the link is taken as the row, and the row is its own chapter link. *Navigate* mode follows
  the site's links instead. The page is fetched by the server (with
  the crawler's politeness rules) and shown **with the site's images, styles and fonts**, which your browser loads
  from the site. Options above the preview:
  - *First match* — picks an element by what it is (its tag, classes, some attributes, the box it sits in)
    instead of its exact place: the first element on the page (or in each row) that has them is used. After
    picking, each characteristic is a chip you can turn on or off; the selector, how many elements match and the
    first one's value update as you do (the first match is outlined in orange).
  - *Images and styles* — off shows a copy that loads nothing from the site (styles inlined, images as placeholders).
  - *Site scripts* — runs the site's own scripts, for pages that build their content with scripts; the preview is
    then fully isolated from Thoth (it can't reach the app, its cookies or its API). Off (the default), the site's
    scripts and inline handlers are removed and only the picker can run. Crawls never run a site's scripts, so a
    pick that only exists after them is marked (*not in the page as the site sends it*). Some sites send an almost
    empty page and build everything with scripts that refuse to run anywhere but on the site itself; the preview
    then stays dark and a note above it says so, with a **Build pages in a browser** button (see below).
  - *Block ads and pop-ups* (on by default) — keeps ads and click hijacks from getting in the way of picking: new
    windows and tabs are never opened; when the page tries to leave for another address (the "click anywhere and
    you land on an ad" trick) it is put back at once; scripts, frames and banners from known ad and pop-under
    networks (`library/catalog/adhosts.js`) aren't loaded, however the page adds them; and a see-through or empty
    layer covering the page, or one that links to another site, is removed when clicked (click again to reach what
    was under it). While picking or navigating, the page's own click handlers don't see your clicks at all. How many
    things were blocked shows next to the option (hover it for the breakdown). Turn it off if a site needs something
    it blocks.
- **Build pages in a browser** (*Crawling* step). For sites that build their pages with scripts: the list and work
  pages are opened in a headless **Chrome, Edge or Chromium installed on the server** and read once their scripts
  have run (*Time for the scripts*, 8 s by default), in the preview and in crawls. Much slower than plain fetches.
  The browser is found in the usual install places, or set `THOTH_BROWSER` to its path (extra arguments:
  `THOTH_BROWSER_ARGS`). It runs with a throwaway profile and no images, and all its traffic goes through a small
  guard in Thoth that only lets it reach public addresses on ports 80/443 (never this machine or the local
  network) and refuses the ad and pop-under networks; pop-up windows aren't opened; robots.txt, the site's pace and bot-protection stops apply to the pages as for any crawl. In Docker,
  install Chromium in the image and run Thoth as a non-root user (Chromium's sandbox refuses root).
- **Source buttons.** Each source card has the same buttons in the same places: crawling on the left (*Update* or
  *Crawl*, *Full crawl*, *Stop*, *Clean crawl…*), the source on the right (*Test*, *Edit*, *Remove*). One that
  can't be used right now is greyed out and says why on hover (e.g. *Stop* when nothing is running).
- **Wrong titles ("On going").** A label a site shows next to a work — its status ("On going", "Completed"), a
  badge ("New", "Hot"), a kind ("Manhwa"), a button ("Read now") — is never taken as the work's name: a crawl takes
  the page's other titles (its heading, og:title), the list's, or one from the work's address
  (`…/manga/solo-leveling-ragnarok/` → *Solo Leveling Ragnarok*). Works an older crawl stored that way are shown
  with such a title at once (no crawl needed), and the source card gets **Fix N wrong title(s)**: it reads only
  those works' pages again for their real name — the site isn't listed, nothing is dropped, and it doesn't count
  as a crawl (the next *Update* still looks at everything since the last one). Their merges and grouping stay.
- **Big sitemaps.** Pages are read up to 8 MB; sitemaps up to 64 MB (the sitemaps.org limit is 50 MB
  uncompressed), `.xml.gz` ones too once unpacked.
- **Clean crawl.** *Clean crawl…* (Sources tab toolbar, and on each source) removes what was crawled — works,
  chapter lists and everything crawls remember (pages seen, sitemaps read, progress) — for every source or one,
  so the next crawl trusts nothing from before. The sources, their settings and what detection found are kept.
  Options: *Start a full crawl right away* (on by default; paused sources are left alone) and *Keep my manual
  merges and splits* (on by default; they apply again once the works are back). Clearing every source also empties
  the cached covers. Type CLEAR to confirm; a source being crawled can't be cleared until its crawl stops.
  API: `POST /api/catalog/clear { confirm: 'CLEAR', sources?: [ids], keepMerges?, crawl? }`.
  - *Wait N s before picking* — the picker waits for the page to finish loading (its images and styles), then
    that many seconds more (up to 60), with a countdown; ↻ shows the page again.
- **Clicks before collecting.** When data is behind a tab or a button ("Chapters", "Show all", "More info"), the
  *Works list*, *Work page* and *Chapters* steps each have **Before collecting, click**: up to 5 buttons or tabs,
  picked in the preview, done in order before that page's data is read (the chapters' after the work page's).
  Crawls don't run a site's scripts, so a click is acted out by what the element leads to: an address (its link,
  a `data-url`/`data-href`/`data-load`, a GET form, an address in its `onclick`) is fetched from the same site,
  following robots.txt — *Add what it loads* adds it to the page, *Open the page it leads to* reads that page from
  then on; a tab that only shows what's already in the page needs nothing (its content is read as it is). The
  preview makes the clicks the same way and says under each what it did (*Added what … loads*, *Opened …*, *Leads
  nowhere: what it shows is in the page already*, *Not found on this page*). With *Site scripts* on, the preview
  clicks for real instead (one every 1.5 s).
- **Automatic settings plus your picks.** With *Detect the settings automatically* on, detection still finds the
  works, sitemaps and address patterns at every crawl, and for sites read with the generic reader the wizard also
  offers the *Work page* and *Chapters* steps: pick what detection can't find (summary, genres, authors, chapter
  rows, clicks before collecting); those picks are kept with the automatic settings. On those steps a box shows
  **what's found automatically on a work of the site** (each field found, with its value, or missing — missing
  fields are marked). When the sitemaps already list the works, the *Works list* step isn't asked (the *Kind of
  site* step says how many were found, with a link to change it anyway).
- **Site files tab** (per source, with *Update* and *Full crawl* buttons; it follows a crawl while it runs):
  - **How the source finds its works** (sitemaps with the works' and chapters' address patterns, list pages, or an
    API), its last crawl and last complete crawl, and what the sitemaps gave: how many were read, unchanged or
    skipped, how many have a problem, the works and chapter addresses found in them, and the content hashes kept
    for the next update.
  - **robots.txt** as the last crawl read it: HTTP status, rules, crawl-delay, the sitemaps it names, its time,
    and the file itself (a server error is shown as such: the site is off-limits until it answers).
  - **Every sitemap** the crawls met, filterable by address, kind and status: its kind (index, works, chapters),
    where it was listed (robots.txt, an index, or the settings), its status at the last crawl that met it
    (*Read*; *Unchanged* — same content hash, an update skipped what it holds; *Skipped* — its date in the index
    didn't change, not even downloaded; *Failed*, *Refused*, *Not a sitemap*, *Disallowed*; *Not read yet*), HTTP,
    entries, what it gave, hash, `<lastmod>`, size, time, when it was checked and when its content last changed.
    The document icon reads a file now: its text, the sitemaps it lists and its addresses (searchable).
- **How sitemaps are understood** (as in Folio): the sitemaps robots.txt names, else the usual places, and every
  sitemap nested in them, at any depth and however it's listed: a sitemap index, other sitemaps listed as ordinary
  entries (`sitemap.xml` listing `chapters-01.xml`…; `.xml`, `.xml.gz`, or a `.txt` named like a sitemap),
  relative addresses, and plain-text sitemaps (one address per line). An index's
  lists of works are read before its chapter sitemaps (a site with one chapter sitemap per month doesn't use up a
  limit before its works). Any address shaped like a work — a work word and the work's own segment
  (`/manga/one-piece`, `/series/x`, `/manhwa/y`, `/comics/…`, `/webtoon/…`, `/title/…`…) — is a work, so a site
  with works under several words gets them all (detection sets one pattern per word: `/manga/* /manhwa/*`; a
  source's work pattern can hold several, separated by spaces). Pages that list works (`/manga/page`,
  `/series/list`, `/genres`…) aren't. A chapter is an address under a work whose last segment is a chapter's
  (`chapter-12`, `ch-12.5`, `episode-3`, `12`). Detection falls back to guessing the most common address shapes
  when no address has a work word.
- **Sources tab:** add a site, *Test* its settings (what the first list page and first work give;
  then pick listed works or paste up to 10 work addresses to test those, each shown with the fields that weren't found),
  *Crawl* it (full), *Update* it (the recently updated works and their new chapters), *Stop*, edit or remove it.
  Each source can update every day or week by itself. While it runs, a crawl shows how it's fetching: works at
  once, requests in progress and waiting their turn, and the pause per site. A crawl reads several works at once (*Works at once*,
  default from Server settings) with as many **requests to the site in progress at once** (crawling is mostly
  waiting for answers): each of those lanes pauses before its next request, starts are staggered, a site asking
  to slow down (429/503, Retry-After) makes them all wait, and a robots.txt `Crawl-delay` means one at a time.
  Kinds of site:

| Kind | For | Notes |
| --- | --- | --- |
| MangaDex (API) | mangadex.org | Official API; chapter languages and content ratings are settings. ~95 000 works: a full crawl with chapter lists takes hours. |
| WEBTOON (Originals) | webtoons.com | The genre pages list every Original; episodes come from each series' list pages. Some of those pages are excluded by the site's robots.txt, so very long series get a partial episode list (shown as such). |
| Manta | manta.net | Works from the sitemap; fields and the whole episode list from the data in each series page. Episodes not free right now (paid, or not out yet) are marked premium. |
| Madara theme | WordPress manga sites using it | List at `/manga/`, chapters from the page or the theme's chapter loader. |
| MangaReader theme | WordPress manga sites using it | List at `/manga/?page=N`. |
| Other site | anything else | Give CSS selectors (list address with `{page}`, each work, title, cover, genres, chapters…; `selector@attribute` for links and images). Use *Test* to check them. |

- **Independent crawls:** each crawl is its own low-priority process, detached from the server: it keeps going
  if the server restarts or stops, and the server picks it up again from its progress file (two at a time; others
  wait in line). *Stop* asks it to save and end; a source being crawled can't be removed until it's stopped.
- **Polite crawling:** the crawler identifies itself with Thoth's generic user agent, **follows each site's robots.txt**, waits between
  requests (setting, 500 ms at least, per lane; robots.txt `Crawl-delay` respected), backs off when the site asks, and never fetches this machine or
  the local network. Sites behind **bot protection** (e.g. Cloudflare challenges) are reported as *blocked*: Thoth
  doesn't try to get around it. Only crawl sites whose terms allow it.
- An interrupted full crawl continues where it stopped; a complete full crawl drops works a site no longer lists.
- **Chapter names are standardized** the way File management renames files: *Chapter 44 - The End*. Dates,
  *3 days ago* (also without "ago" at the end: *9 Months*, *6h*, *Jan 4*), view counts, badges and reading-button labels
  glued to the name (*Start Reading*, *Read First*, *Now Free*) are dropped, and the number said twice (*Chapter 44 - 44*,
  *Ch. 44 - Ch. 44*) once; the name as the site shows it is kept. Chapter lists that show only the last chapters
  until *Show more* / *Load all* is pressed, or that come in pages, are followed to the end (other-site and Madara
  sources). Covers and alternative titles also come from the page's standard tags (Open Graph, schema.org) and
  rows labeled *Alternative*, *Other names*… when the theme doesn't show them.
- The crawl's progress bar shows the **time left**, from the speed of the works read so far.
- **Premium chapters** (behind coins, a pass, early access, or unavailable on MangaDex) are marked *Premium*: listed,
  but not readable for free right now; the chapters your library lacks say so too (a free copy on another source
  is preferred).
- **Chapter sitemaps.** Sources listed from sitemaps also read the sites' **chapter sitemaps** (when chapters are
  wanted): every chapter address is matched to its work by the start of its path (`/manga/x/chapter-12` →
  `/manga/x`; by the chapter pattern when the source has one) and added to the chapters its page shows, with the
  sitemap's date. A work gets its full chapter list even when its page shows only some (a list that loads more as
  it's scrolled, "Show all"…). The crawl's log says how many chapter addresses the sitemaps held.
- **Lists that load more as they're scrolled.** A *Before collecting* row can be **Scroll to load more** instead of a
  click: pick the list that scrolls (or leave it empty for the page) and press **Scroll it** — with *Site scripts* on,
  the preview scrolls it and notes what the page asks the site for (e.g. a chapters API with a page number or a
  cursor). You can also type that address (your browser's developer tools, Network tab, show it). Crawls ask for it
  from the first page on, follow the next page or cursor the answers give until nothing new comes (at most 200
  requests, same site, robots.txt followed), and turn JSON answers into chapters (number, name, link — built like
  the page's own chapter links when the answer has none —, date, locked/premium); HTML answers are added to the page.
- **Interacting with the preview.** *Interact* mode passes your clicks to the page (open a tab, "Show more"…) so
  hidden things can then be picked; a click made there can be kept as a click before collecting (*Do this click
  before collecting*). *Show hidden content* shows what the page hides (collapsed text, other tabs, `hidden`
  elements) so it can be picked — crawls read hidden content anyway.
- **Text that isn't part of titles.** The Merge tab has a list (one per line) of text removed from every catalog
  title, in any case and wherever it is — a site's own tag like `[Asura Exclusive]`, `(Webtoon Official)`,
  `Season 3`… — so the same work on different sites gets the same title. It says how many titles it changes;
  saving it merges the works that are now certainly the same.
- **Titles without noise, and versions.** What sites add to a title is taken out: `(Official)`, ` - engsub`,
  `[Eng Sub]`, the source's own name (` - Site name`), "Read … Online". Version markers — `[AI ANIMATION]`, `[AI CC]`,
  `[MOTION]` (Animated); `Raw`; `Colored`, `Full Colored` (Colored); `Uncensored`, `Uncen` (Uncensored), several at once,
  in brackets or not — say which version a work is, and **versions of a work are one catalog entry**, as in a
  library: its card says "N versions" and its page has a tab per version (Regular first) over the chapters. Works
  are only merged with works of the same version. (Libraries recognize the same markers in brackets:
  `One Piece [AI ANIMATION]` is the Animated version.) Several words together count too, with `Official`, the kind
  of work and words like `Version`/`Edition` around the marker: `(Official Colored)`, `- Official Colored`,
  `(Colored Edition)`, `(Official English Raw)`, `(Full Color Official Translation)`, `(Colorized)`, `(In Color)`;
  `(Official Manhwa)`, `[Official Webtoon]`, `(Official Light Novel)` are noise, and when the site gives no type the
  kind named becomes the work's type. Full-width and East Asian brackets count (`【Colored】`, `（カラー）`), and so do
  other languages' words for colored (`Coloreado`, `Colorido`, `En couleur`, `Koloriert`, `カラー`, `컬러`, `彩色`).
  Besides the title, a work's version is also found in **its genres, tags or categories** — `Colored`, `Full Color`,
  `Full Colored`, `Uncensored`, `Raw` among the others — and **its page's address** (`/manga/work-colored/`). A
  color tag on a manhwa, manhua, webtoon or comic says nothing (those are in color anyway).
- **Each field its own.** A name read both as an author and as a genre or tag stays where it belongs (a known
  genre stays a genre, anything else an author), and other titles that are a genre, tag, author or a row's label
  ("Genres:") are dropped — for works already read too. A guessed "Alternative:" row is read up to the next row's
  label. When a work is read again, its genres, tags, authors and other titles are replaced by what the page has now.
- **Change a version by hand.** When a title says the wrong version (a work found *Regular* that is colored), an
  administrator opens the work and uses **Change version** (on the page, or on a site's tab of a merged work):
  *From the title* or the versions ticked (none = Regular), for **one site's entry** or all sites of that version.
  It stays when the sites are read again, and the page says "version set by hand (the title says …)". A merged
  work whose sites end up in different versions stays one work in the list, with **one tab per version**: each tab
  has that version's sites and chapters (a merged work's colored site and a separate "Work (Colored)" share the one
  *Colored* tab). Every version shows the work's own metadata (cover, title, genres and tags, summary); only the
  version tag after the title, the sites and the chapters change. A download job takes each version's chapters
  from that version's sites only.
- **A work's chapters:** tabs over the list — **All chapters** (every chapter of every source once, with a link to
  each source that has it; premium ones marked) and one tab per source.
- **Changed reading settings are applied to every work:** when a source's selectors, clicks, patterns or kind of
  site change, its next *Update* reads every work again (not only the ones the site changed), so nothing keeps
  what the old settings found.
- **English titles first:** a work's title is its English one when the site gives several (tagged by language,
  or the one that reads as English), also for works merged across sources.
- Covers are fetched by the server, once: browsers never contact the sites. A work's cover is **saved for good**
  (`data/catalog-covers/`, not counted against the thumbnails cache's disk limit and kept through clean crawls, so
  the works that come back reuse it); it's deleted only when its source is removed. The works' metadata (titles,
  genres, chapters…) is saved too (`data/catalog/<source>/`), so nothing is fetched again until the next crawl.
  Site icons stay in the thumbnails cache (`data/cache/catalog-covers/`).
- **Covers are saved while crawling:** after reading the works, a crawl saves the cover of **every** work it
  doesn't have yet (*Downloading covers* on the Processes page), at the site's pace and following its robots.txt
  like the pages, so browsing the catalog shows them from disk and never waits on the site. Covers already saved
  (also ones saved earlier while browsing) aren't fetched again; a cover the site won't give is asked again after
  a week. JPEG or PNG is asked for first.
- **Matching works by their covers:** each saved cover gets a fingerprint (a 64-bit perceptual hash of the
  picture in gray, worked out without any image library from JPEG and PNG; WebP, AVIF and GIF covers are saved but
  not compared). The same picture at another size, quality or format comes out a few bits apart; different covers
  about half. Works of the same version whose covers are at most 8 bits apart are **suggested** on the Merge tab
  (*Same cover*, whatever their titles), and with the same main title they're **merged automatically** (*Same title
  and the same cover*). A picture 3 or more works of one site share (its "no cover" image) or one that looks like
  more than 10 others never counts.
- **Catalog caches** (each its own process, on the Processes page, sizes in Server settings → External catalog):
  - *Catalog works* keeps ready answers for the catalog's list, filters and work pages (default 32 MB). An answer
    counts only while the catalog's data is the same: a crawl writing new works (every 30 s and at the end), a
    merge, a setting or a library change makes it be built again.
  - *Catalog thumbnails* keeps the covers and source icons in memory (default 48 MB) and on disk (default 2 GB;
    past it the oldest go). Covers are fetched from a site at most 4 at a time; one that failed isn't asked for
    again for 30 minutes. After each crawl, and a minute after the server starts, the covers not cached yet are
    **fetched ahead** in the background, one at a time per site, 30 a minute at most (*Covers fetched ahead per
    minute*; 0 fetches them only when someone looks at them).
- Storage: `data/catalog/<source>/` (`works.json`, chapter lists in `chapters/`, `state.json`). Removing a source
  removes them; your library is never changed by the catalog.

### Downloads (catalog works into a library)

**Downloads** (administrators, in the sidebar after External catalog) has **jobs** that download works of the
external catalog into a library, one CBZ per chapter, on a schedule. Create one with *New download job*, or from
a work's page in the catalog (its **Download** box: add it to a job, or start a new job with it).

- **Works:** pick them one by one (search the catalog), or tick sites and *Download every work from the ticked
  sites* (works that appear there later are added by themselves; a work taken out by hand stays out). Download
  order: title, order added, newest chapters first, or your own (arrows).
- **Sites & quality:** the sites the job may download from, in order. *Site order* takes each chapter from the
  first site with a whole copy; *Best quality* looks at the first page on every site and takes the copy with the
  widest pages. Each chapter is downloaded **once**, and several chapters at a time (1–6). *Page images at once
  per chapter* (1–8, default: as each site allows) sets how many of a chapter's pages are fetched together; a site
  may then get up to chapters × pages requests at once (16 at most), still with its pause between requests,
  robots.txt and slowing down when it asks.
- **Stop or cancel:** *Stop* starts no new chapter and finishes (and saves) the ones being downloaded. *Cancel
  now* ends the run at once: chapters still being downloaded are dropped — nothing of them is saved, they aren't
  marked failed, and they're downloaded on the next run; chapters already saved stay.
- **Split chapters:** when one site has a chapter whole (5) and another has it in parts (5.1, 5.2), only one of the
  two is downloaded — the whole one, unless its parts were downloaded already or the whole one can't be had
  (premium everywhere, failed); the others show *Not needed (split chapter)*. A decimal chapter on a site that also
  has the whole one (5 and 5.5 on the same site) is an extra chapter and is downloaded as usual.
- **File names:** `Chapter 12.cbz`, or `Chapter 12 - The Name.cbz` when the chapter has a name of its own. A site's
  label instead of a name ("Oneshot", "New", "Read online") is left out, and another site's real name is used when
  one has it. Files already named that way (`Chapter 5 - Oneshot.cbz`) are renamed by themselves after a library
  scan — a file job ("Renaming files (by Thoth)" under Processes → Tasks) that keeps reading progress and read
  lists; a file whose new name is taken stays as it is. The Rename page proposes the same.
- **Work types** (Works tab): which versions to download — Regular, Colored, Raw, Uncensored, Animated, each its
  own work folder (`Title`, `Title (Colored)`…) — and what to do with a version of several types at once
  (`Title (Raw, Uncensored)`): download it when any of its types is ticked (default), only when all are, or never.
  A site's copy set to another version by hand in the catalog (one site's entry made Colored) is downloaded as that
  version, into that version's own folder (`Title (Colored)`), not the Regular one's.
- **Covers:** each work's cover is saved into its folder as `cover.jpg`/`.png`/`.webp` (the library uses it as the
  work's cover when there's no metadata cover); a folder that already has one keeps it. It can be turned off per job.
  Covers are saved for the folders that get chapters in a run; **Save missing covers** on the job's card downloads
  no chapters and saves a cover into every folder of the job's works that has none.
- **Check chapters** (job card): matches every chapter of the job's works again with the library and its folders,
  downloads nothing, and lists per work what's missing: chapters to download (the next run takes them), locked
  (premium everywhere), failed, on no site the job downloads from, and gaps (numbers up to the last chapter that
  neither the library nor any site has). A downloaded chapter whose file was renamed by hand is found again by its
  number; one whose file is gone (and isn't in the library elsewhere) is downloaded again by the next run. A
  **Download the N missing now** button starts a run.
- **Matched work's metadata** (off by default): when the catalog work is matched with a work of the library, its
  metadata (authors, genres, tags, summary, year and publisher, as set by Edit or Identify) goes into the chapters'
  `ComicInfo.xml` instead of the site's, and its cover (chosen in Edit, a folder source's or Identify's, else its
  folder's `cover.jpg`) is saved into the folders before the site's. A version without its own library work yet
  (`Title (Colored)`) takes the work's. Whatever the library work hasn't got still comes from the site.
- **Chapters:** a chapter range, at most N chapters per run, and a blacklist of genres and tags.
- **Schedule:** by hand, every few hours, every day, or on some days, at a time (server time).
- **Where files go:** into the work's folder when the library already has the work (chapters it has are never
  downloaded), else a new folder named after it. Files are named the library's way (`Chapter 12.cbz`,
  `Chapter 12 - The Name.cbz`) with pages `001.jpg`, `002.jpg`… in reading order and a `ComicInfo.xml` (series,
  number, title, people, genres, the chapter's address). The library is scanned after each run.
- **What is never done:** premium or locked chapters are not unlocked — a chapter that is premium everywhere
  **waits** (nothing is requested) and is tried again on later runs, when a site may have it for free. robots.txt
  (also of the image servers), each site's pace and parallel requests, and bot checks are respected as when
  crawling; the user agent is Thoth's own.
- **Broken copies are replaced:** a page that isn't an image (an error page), is cut off, unreadable, a tiny
  placeholder, or a chapter whose pages are all the same image, makes the job take that chapter from the next
  site. Failed chapters are tried again once a day; *Full pass* tries them all and downloads again the files that
  are gone from the library. Each work's **Chapters** view shows every chapter's state (downloaded — from which
  site, pages, size, width; to download; waiting; failed and why).
- **Retry failed chapters:** *Retry failed (N)* on a job's card (all its failed chapters), on a work's **Chapters**
  view (that work's), or the retry button on one failed chapter starts a download of just those chapters at once,
  without waiting for the next run or the once-a-day retry (the job's per-run limit and its other waiting chapters
  don't hold it up). It shows in Processes → Tasks as "Retry of N failed chapter(s)". Not while the job is
  downloading.
- Pages are found on the chapter page (the usual reader areas, lazy-loaded images, image lists in the page's
  scripts; a source can name its own with the `pageImages` selector) or, for MangaDex, its API.
- Chapters whose files are already in the work's folder (downloaded by another job, copied in by hand, not scanned
  yet) aren't downloaded again; only what's missing is.
- The catalog marks works that are **in a download job** (next to *In library*). In a job's settings, ticking sites
  under *Works from these sites* lists their works to add (all of them at once with *Add all shown*). Works
  already in the job aren't listed again (the list says how many it left out).
- Each run is **its own process**, like a crawl (it keeps going if the server restarts): it works out what to
  download itself (reading the library and the catalog from disk, read-only), then downloads it. Shown on the
  Processes page (Downloads) and under Processes → Tasks with its log. The log has every error as it happens (the
  site's answer, the image's address, what's under a network error), each **change of site and why** ("Site A
  failed: page 2 of 3: … ; changing to Site B", "skipping Site A (premium there)"), with *Best quality* the widths
  compared and the order chosen, and a crash of the run's process. Storage: `data/downloads/<job>/` (`state.json`: every chapter's state, `run.json`,
  `progress.json`). Deleting a job keeps the downloaded files.
### Library and work settings

| Setting | Library (Manage libraries → Edit) | Work (its page → Edit) |
| --- | --- | --- |
| Default order of works | Title A–Z (default), Recently added, Recently updated or Score (readers can still change it on the page) | — |
| Chapters shown as | Tiles (default) or List | Library default, Tiles or List |
| Chapter order | First chapter first (default) or Last chapter first | Library default, either (readers can flip it on the page) |
| Reading mode | Automatic (default: `ComicInfo.xml`, then online metadata, else left to right), or a fixed mode for every work | Library default/automatic, Left to right, Right to left, Continuous |
| Cover | Metadata covers: only when missing (default), always, never | Pick any image: automatic, first page, each matched site's cover, folder-source images, or upload one |

## Tests

`npm test` runs the offline suites (about a minute); `node tests/run.js all` adds the slow and online ones
(scan processes, metadata sites, GitHub). Each suite starts the server from this folder with its own
temporary data folder, so `data/` is never touched. See [HANDOFF.md](HANDOFF.md) for details.

## Structure

| File | Purpose |
| --- | --- |
| `index.html` | Markup for sign-in/setup view, app shell, account menu, dialogs, reader |
| `css/styles.css` | Theme tokens (light/dark), layout, components, cards, reader, responsive rules |
| `js/store.js` | API client for the server |
| `js/i18n.js`, `js/i18n-library.js`, `js/i18n-downloads.js` | Translation strings (en, es, fr, de, pt) |
| `js/downloads.js` | Downloads: jobs, a job's settings, a work's chapters, the Download box on catalog works |
| `js/icons.js` | Inline SVG icon set |
| `js/app.js` | Routing (`#home`, `#series/<id>`, …), sidebar, account menu, profile, users, updates |
| `js/library.js` | Home, libraries, series, books, search, collections, read lists, library management |
| `js/reader.js` | The reader |
| `server.js` | Zero-dependency web server: page + CSS/JS, accounts API, library API, update API |
| `auth.js` | Accounts: first-user setup, sign-in, sessions, roles, library access |
| `supervisor.js` | Runs the server as a child process and restarts it after updates or crashes |
| `config.js` | Server settings (`data/config.json`), including metadata API keys |
| `library/` | `zip.js` (CBZ reader), `scan-core.js` + `scan-worker.js` (file analysis in a separate low-priority process), `scanner.js` (scan queue, applying results), `media.js` + `media-worker.js` (pages/covers: cache and media process), `rename.js` + `rename-worker.js` (renaming jobs), `db.js` (storage, versions, memoized views), `api.js` (routes), `metadata/` (online metadata: `providers.js` per site, `index.js` queue, merging, covers, Identify), `downloads/` (download jobs: `index.js` jobs/plan/queue/schedule, `runner.js` the run's own process, `pages.js` a chapter's page images, `images.js` image checks, `cbz.js` CBZ writer) |
| `updater.js` | Checks GitHub for releases/pushes and installs them |
| `Dockerfile`, `docker-compose.yml` | Container setup |
| `deploy/` | systemd service, install/uninstall scripts, nginx example |
| `tests/` | Test suites and runner (`npm test`) |
| `HANDOFF.md` | State of the project for whoever works on it next |

## Updates

The **Updates** page (sidebar, or account menu → *Check for updates*) checks
[github.com/ChonaCio/Thoth](https://github.com/ChonaCio/Thoth) two ways:

| Option | What counts | Ordering |
| --- | --- | --- |
| **Check for releases** | GitHub releases (not drafts) whose tag **and** title are both `vX.Y.Z` | Numeric, major → minor → patch (`v0.10.0` > `v0.9.9`) |
| **Check for pushes** | Any tag named `pN`, with or without a release | By `N` (`p10` > `p9`) |

**Publishing:** for a release, tag the commit `v1.2.3` and create a GitHub release titled `v1.2.3`.
For a push build, tag it `p1`, `p2`, … (`git tag p4 && git push origin p4`).

**Installing** is done by the Node server (`updater.js`) and is a **delta** whenever possible: when the app
knows which commit it's running, it asks GitHub which files differ between that commit and the update,
downloads only those, and deletes the files the update removed (renames included). Nothing is written until
every changed file has been downloaded. If the running commit is unknown (e.g. a copy downloaded as a ZIP) or
more than ~300 files changed, it downloads the whole version instead and copies only the files that differ.
Every replaced or removed file is backed up to `.updates/backup-<time>/`, and the Updates page says how many
files changed. `data/`, `.git`, `.claude`, `.env`, `node_modules` and `.updates` are never touched. If the update changed server code, the server
**restarts itself** right after installing (no manual step), and the open page reloads when it's back.

**Any version, older ones too.** Under each check, *All versions* lists every release (or push) with what it is
to you: *Installed* (reinstall it), *Newer* or *Older* (**downgrade**). Going back always downloads that whole
version (GitHub's comparison can't describe a step backwards), and the same backup is made first. Files that
only newer versions have stay in place (older code doesn't use them). Data saved by a newer version may not be
understood by an older one, which the confirmation says.
- **How the app knows its version.** The version isn't written in a file; the app works out which commit it's
  running, then names it after the repository's tags. *Release* is the highest `vX.Y.Z` release that commit
  contains, and *Push* is the highest `pN` tag it contains. If the code is past a tag, it shows e.g. `p3 +2 commits`.
  The commit comes from whichever changed most recently:
  - a **git checkout**: `.git` is read directly (no git binary needed), so `git pull` updates the version;
  - an **update installed from the Updates page** (recorded in `.update-state.json`);
  - a **container build or `deploy/install.sh` install**: `scripts/stamp-build.js` records the commit in
    `.build-info.json`, because those copies have no `.git` folder.

  Lookups are cached for 10 minutes, and *Check for releases/pushes* always refreshes. The server also prints
  its version when it starts. A copy downloaded as a ZIP (no `.git`, no build info) shows *Unknown* until
  its first update.
- Change the source repo with `thoth.updateRepo` in `package.json` or the `THOTH_UPDATE_REPO` env var.
- Set `GITHUB_TOKEN` to raise GitHub's limit of 60 unauthenticated requests per hour, or to use a private repo.
- Only administrators can check for or install updates. Cross-site requests are rejected.

## Run as a Linux service (start on boot)

Needs a systemd-based Linux (Ubuntu, Debian, Fedora, RHEL, …) and Node.js 18+ installed system-wide.

```bash
git clone https://github.com/ChonaCio/Thoth.git
cd Thoth
sudo bash deploy/install.sh
```

The script:

1. Creates a `thoth` system user (no login shell).
2. Copies the app to `/opt/thoth`, owned by that user, so it can install updates.
3. Creates the settings file `/etc/thoth/thoth.env` (port, listen address, optional `GITHUB_TOKEN`).
4. Installs `/etc/systemd/system/thoth.service`, enables it on boot, starts it and checks that it responds.
5. Prints the addresses other devices can use, warns if a firewall (ufw/firewalld) needs the port opened,
   and reminds you to create the first user.

Accounts, libraries and reading progress are stored in `/opt/thoth/data/`.

**Comic folders:** the service runs as the `thoth` user, which needs read access to your library
folders. For example: `sudo setfacl -R -m u:thoth:rX /srv/comics` (or add `thoth` to a group that can read
them). Folders under `/home` work too; the service can read them but never write to them.

Options: `--dir /opt/thoth`, `--user thoth`, `--port 3000`, `--host 0.0.0.0`, `--no-start`.
Running it again updates the app and unit but keeps your settings, installed-version record and backups.

| Task | Command |
| --- | --- |
| Status | `systemctl status thoth` |
| Logs | `journalctl -u thoth -f` |
| Restart (after editing settings) | `sudo systemctl restart thoth` |
| Stop / start | `sudo systemctl stop thoth` / `sudo systemctl start thoth` |
| Remove from startup (keep files) | `sudo bash deploy/uninstall.sh` |
| Remove everything | `sudo bash deploy/uninstall.sh --purge` |

**Network access.** The service listens on all interfaces (`HOST=0.0.0.0`), so devices connect to
`http://<server-ip>:3000`. Open the port in the firewall if one is active. For HTTPS or port 80, put nginx in front
(see [deploy/nginx-thoth.conf](deploy/nginx-thoth.conf)) and set `HOST=127.0.0.1`.

**Updates under systemd.** When an installed update changes the server code, the built-in supervisor
restarts the server inside the service (the service itself keeps running), and the open page reloads on its own.

**Hardening.** The service runs as an unprivileged user and can only write to its own folder
(`ProtectSystem=strict`, `ReadWritePaths=/opt/thoth`). It can still bind ports below 1024 (e.g. `PORT=80`).

## Notes

- Over plain `http://`, passwords and session cookies travel unencrypted on the network. Use HTTPS
  (nginx + certbot, see `deploy/nginx-thoth.conf`) if the network isn't trusted.
- Add a sidebar page: add an entry to `NAV` in `js/app.js` and a `nav.<id>` string in each language.
- Add a language: add it to `LANGUAGES` and a matching block in `TRANSLATIONS`.
