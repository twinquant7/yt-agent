# Build plan: History For Real agent (copy of the space agent, new footage sources)

Goal: a second automated channel (~/history-channel) that makes "Life Inside..." history documentaries (10-12 min) and Shorts,
same pipeline as ~/science-channel (Claude script 3 passes + web fact check, Kokoro voice, contact-sheet-checked visuals,
ffmpeg render, word captions on Shorts, view insights, A/B kit, safe uploader). First videos wait for owner review
(config autoPublish: false). The space agent must not be affected (it builds its first 12-minute video today).

Decision: COPY the space tools into ~/history-channel/tools (not a shared library yet). Reason: the space agent is mid-rollout of the
long format; a refactor of its live code now risks both channels. The copies differ in footage, prompts and schedule. Shared code
that already lives in banyan-tales/tools (agent-lib claudeOnce/withLock, youtube.mjs uploader) stays shared. A later merge into
one parameterised pipeline is a possible follow-up, not part of this build.

Changes in the copy:
1. tools/footage.mjs (new) replaces NASA search/download in media.mjs. search(words, 'image'|'video') -> items
   {id, kind: 'image'|'clip', title, about, image|video url, duration, credit}. Sources, rights filter first:
   - Wikimedia Commons API (no key): images and videos whose extmetadata LicenseShortName is Public domain / PD-* / CC0 /
     "No restrictions"; image url = thumburl at width 1920; video = original file url (webm/ogv), duration from imageinfo.
   - Internet Archive (no key): advancedsearch mediatype:movies AND collection:(FedFlix OR usnationalarchives) only (other
     items' public-domain marks are unreliable); metadata API -> the .mp4 derivative and its length.
   - US National Archives API: later, when the owner gets a key (not in this build).
   media.mjs pictures() keeps its flow (pick, clean-stretch, sheet checks) with prompts rewritten for history: wrong era or
   place, modern photos for past events, movie stills/re-enactments, gore or dead bodies, text-heavy documents (unless the words
   are about that document), maps full of labels, people at desks. Wide pool searches: subject + photograph/film/painting.
   hashtags: #history #<subject> #documentary.
2. make.mjs / short.mjs: history SYSTEM prompt (family audience, accurate, no gore, real people), search words describe
   archive photos/paintings/old film, fact check prefers national archives, museums, universities, Britannica; description
   credits "Film and photographs: public-domain archives (Wikimedia Commons, Internet Archive)". Playlists "History For Real"
   and "History For Real Shorts". Same lengths and Shorts count as space.
3. daily.mjs: Shorts 1 a day at 13:00 UTC; long videos Tue and Sat 15:00 UTC; nextTopic uses topics.json then Claude with a
   history prompt (no NASA feed); tokens banyan-tales/secrets/youtube-tokens-history.json; refuses to sign in to Banyan Tales or
   Space For Real (KIDS_CHANNELS-style list); lock port 47814 (PORTS.history added to agent-lib).
4. run.ps1/run-hidden.vbs copied with "History channel" toasts; Task Scheduler "History Channel Daily" at 14:00 and 21:00 IST
   (after the space runs at 11:00 and 17:30) — created only after the owner approves the first video.
5. topics.json: the 12 topics in ~/history-channel/PLAN.md. config.json {autoPublish: false}; channelId set by --sign-in.
6. Tests: copy the space tests, adapt slot expectations to the new schedule; add footage.mjs tests with fake fetch
   (rights filter: non-PD Commons files and non-government IA items are dropped).

Verification: node --test tests/*.test.mjs passes; live smoke: footage search for topic 1 returns PD images and clips;
make.mjs on topic 1 produces a 9-13 min video + thumbnail + upload.md + A/B kit (owner reviews before any upload);
space channel tests still pass and its files are untouched except agent-lib PORTS (one added key).

## Revision 1 (Codex review findings HIST-01..05, all accepted)
- HIST-01 sign-in: --sign-in authenticates into a temporary token file (YOUTUBE_TOKENS=<tmp>), checks the channel (must not be
  Banyan Tales or Space For Real; if config already has a channelId it must be that one), and only then renames the temp file
  over youtube-tokens-history.json and records channelId. A refused or failed sign-in deletes the temp file and leaves the old
  token and config untouched. Test with a fake auth step.
- HIST-02 shared laptop: history never runs while a space run holds the space lock: the history run first takes the space port
  (PORTS.space, waiting up to 30 min, else skips with a log line), then its own port, so the two never build at once. To keep the
  space runs from being skipped by a long history run, the history budget is 110 min and its runner limit 140 min, and its
  scheduled runs are 14:30 and 21:00 IST (space: 11:00 and 17:30, each at most 180 min), so scheduled runs cannot overlap.
  Manual history builds (the first video) go through the same lock order and start only after today's space run has finished.
- HIST-03 media: footage.mjs also owns fetching: downloadImage(item, out) fetches item.image (timeout 90 s, ffprobe check,
  temp file + rename, max 40 MB) and videoSource(item) returns {url: item.video, duration} after an ffprobe of the remote file
  (timeout 60 s; webm/ogv/mp4 all read by ffmpeg over HTTPS with range requests; files over 2 GB skipped). media.mjs calls these
  instead of the NASA assetList/https helpers, which are removed from the copy. Tests: fake fetch + a tiny local file served
  through a file URL stand-in for the probe path.
- HIST-04 file names: ids are namespaced by source ("commons:File:...", "ia:<identifier>/<file>"); local names are
  <short readable part>-<first 10 hex of sha256(id)>. Test: "File:A B.jpg" and "File:A_B.jpg" get different names.
- HIST-05 credits: every item carries source, license, pageUrl and credit ("<title>, <source>, <license>"); pictures() copies
  them into the picks (so pictures/picks.json is the complete provenance manifest); credits() lists credit lines and its
  overflow notice says "and N more from public-domain archives (full list kept with the video)".

## Revision 2 (HIST-06 partly accepted, HIST-07 accepted)
- Space has priority, enforced on the history side only (space code unchanged). Every history entry point that builds or
  uploads (daily run, make.mjs, short.mjs CLIs) computes nextSpace = the next 05:30 or 12:00 UTC (space task start times) and a
  hard stop = nextSpace - 5 min. If less than 30 min remain it does not start (log line, exit 0). Otherwise its budget is
  min(110 min, hardStop - now - 45 min, at least 0) for starting new stages, and a timer at the hard stop kills the history process
  tree (taskkill /PID <own pid> /T /F) so the space lock and the CPU are free before the space task starts. Stages are resumable
  (cached by input hash, atomic writes), so a killed stage repeats on the next history run. Delayed or manual history starts are
  covered because the stop time is computed from the clock, not from the history schedule. The history run still waits on the
  space port (up to 30 min, within the hard stop) so it never starts while a space run is going.
  Tests: nextSpace/hardStop calculation for times before, between and after the two space starts, and the "too little time" skip.
- HIST-06: direct space commands (node tools/make.mjs / short.mjs in ~/science-channel) are only ever started by the assistant
  by hand; rule: none while a history build runs, and the first history build starts only after today's space run has exited
  (checked by the space lock port being free and last-run.json being newer than the run's start). Space code is not changed to
  keep its first 12-minute rollout untouched.

## Revision 3 (HIST-08 accepted)
- The hard stop is enforced by an independent watchdog process, not a timer inside the (possibly blocked) Node process:
  tools/deadline.mjs startWatchdog(hardStop) spawns a detached, hidden PowerShell process that sleeps until hardStop, then
  looks up the history process by PID and only if its CreationDate equals the recorded one and its CommandLine contains
  "history-channel" runs taskkill /PID <pid> /T /F (whole tree: ffmpeg, ffprobe, claude). A normal exit kills the watchdog
  (process 'exit' handler, synchronous kill), so it never fires at a reused PID; the CreationDate check covers a crash where the
  exit handler did not run. Windows frees the lock ports the moment the process dies.
- Test (real processes, Windows): a node child that holds a TCP port and starts a blocking `ping -n 30 127.0.0.1` via
  execFileSync, with a watchdog deadline 3 s ahead: after ~4 s the port can be taken again and neither the child nor ping exists.
  A second test: the watchdog of a process that exited normally is gone and kills nothing.

## Revision 4 (HIST-09, HIST-10 accepted)
- HIST-09: the watchdog identifies the history process by PID + CreationDate only (recorded when the watchdog starts; Windows
  never gives two live processes the same PID, and a reused PID has a later CreationDate). No command-line substring check.
  The test launches the child exactly as the CLI is used: `node tools/<entry>.mjs` with a relative path from ~/history-channel.
- HIST-10: the history run.ps1 timeout runs `taskkill /PID <node pid> /T /F` (whole tree, grandchildren included) and waits until
  no process in that tree remains (poll Win32_Process by ParentProcessId recursively from the recorded tree, up to 30 s) before
  writing the timeout line. The watchdog also kills by tree from the root PID; descendants that outlive an already-dead root are
  covered because the runner and watchdog both kill the tree while the root is still alive (the watchdog fires before the
  runner's limit only when the hard stop comes first, and the runner's limit is never later than the hard stop: run.ps1 limit =
  min(140 min, minutes to hard stop)). Test: runner-style kill of a node child that starts a long `ping` grandchild through
  `cmd /c` leaves no ping process.

## Revision 5 (code inspections 1-2, 2026-12-14; all fixed in the build)
- Clips are cached per source AND start second (a retry with another clean stretch re-cuts). Sign-in restores the old token if
  the config cannot be written. Videos of unknown size or over 2 GB are not used. Tests find banyan-tales relative to themselves.
  --approve needs at least 15 min of budget.
- Rights (Internet Archive): collection membership is not evidence, and neither is a National Archives record group (it says whose
  files a film is in, not who made it). Until the owner has a National Archives API key (item-level "Unrestricted"), a film is used
  only if a named federal agency published it itself with a public-domain mark (gov.<agency>..., e.g. gov.dod.dimoc); the full
  record is re-checked before use (no copyright/restricted/courtesy wording, no commercial newsreel names). The evidence is kept
  in pictures/picks.json. Topic 1 still has 7 such submarine films; other topics lean on public-domain photos from Commons.
- Watchdog (inspection 3): a Windows Job Object. The watchdog confirms the process identity, assigns it to a new job (every later
  child joins automatically, no polling gap), and only then reports ready (else the run does not start). At the hard stop, or as
  soon as the history process ends, it terminates the job: the process and every descendant, nothing else. This replaces the
  accepted residual risk HIST-11. Checked live: ffmpeg and the Claude CLI run normally inside the job.
- Rejected (inspection 3, HIST-R03): Group-Object -AsHashTable -AsString does exist in Windows PowerShell 5.1 (verified on
  5.1.26100); the code no longer uses it anyway.
- Images are streamed to disk and stop at 40 MB.
- The first video is built through node tools/daily.mjs (recorded in log.json, so --approve works); make.mjs/short.mjs CLIs are
  for test builds (a test build of a queued topic is resumed, not repeated, by the daily run).

## Follow-ups after code inspection 4 (not fixed; inspection budget used)
- HIST-R01 (inherited from space): an interrupted visuals stage repeats its searches and Claude picks on the next run (downloaded
  files and frame sheets are reused). Only matters if that stage cannot finish within one budget (it takes about 20 min).
- HIST-R02 (inherited from space): a build killed by the watchdog/runner (not a caught checkpoint) still counts as an attempt.
- Fixed from inspection 4: the Internet Archive record check now reads every metadata field and every file entry (HIST-R03).
