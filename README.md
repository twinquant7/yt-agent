# yt-agent

Code for two automated, faceless YouTube documentary channels, built only with free tools
(Claude for scripts, Kokoro voice, public-domain pictures and film, ffmpeg).

| Folder | What it is |
|---|---|
| `science-channel/` | Space For Real: space explainers, long videos and Shorts, NASA public-domain media |
| `history-channel/` | History For Real: history documentaries from public-domain archives (Wikimedia Commons, Internet Archive US government film) |
| `banyan-tales/` | Shared library used by both: YouTube upload, locks, background sound, voice |

Each channel runs from `tools/daily.mjs` (Windows Task Scheduler via `run-hidden.vbs`). Tests: `node --test` in a channel folder.

Sign-in files, rendered videos and run logs are not in this repository. `index.html` and `privacy.html` are the app's home page and privacy policy.
