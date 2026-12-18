# History channel plan (2nd channel, personal side income)

Status: planned 2026-12-14. Build starts after Space For Real's first 10-12 minute video goes out (Wed 16 Dec, 9:30 pm IST)
and looks right. Same free pipeline as the space channel (~/science-channel), new footage sources.

## Name
**History For Real** — a pair with Space For Real (shared style, easy to cross-promote).
- A dead channel with that name exists (0 subscribers, handle @historyforreal-z2i), so the plain handle @historyforreal may be
  taken. In Studio, try @historyforreal first, then @historyforrealtv or @realhistorystories.
- Other names checked: "Life Inside History", "Lived Through History" and "One Day Back Then" are all used by tiny channels.

## What gets views (YouTube data, videos since June 2025)
- "Life inside" / "would you survive" about ordinary people, like the space channel's best Shorts:
  "How Bad is the Smell in a Cold War Submarine?" 2.5M (8 min), "The Real Life Inside a T-34 in the Russian Winter" 1.4M (24 min),
  "Would You Survive ONE DAY in Medieval England?" 2.0M (50 min).
- Famous disasters retold: Titanic videos 0.75-2.5M (18-43 min).
- Avoid: "uncensored war footage" style (gets views but graphic violence loses advertisers and risks age restriction).

## Format
- Long videos 10-12 min, "Life Inside..." told through real people: what they ate, where they slept, what went wrong.
- Shorts 30-40 s cut from each long video's facts, "what would happen to YOU back then" hooks.
- General audience (not made for kids), every fact checked against a web source (same fact-check step as space).
- Start smaller than space (the laptop and Claude usage are shared): **1 Short a day + 2 long videos a week**.
- Runs at 2:00 pm and 9:00 pm IST, after the space channel's 11:00 am and 5:30 pm runs.

## First 12 topics (in order; footage checked or very likely free)
1. Life Inside a WWII Submarine: 60 Days Under the Sea
2. The Titanic's Last Night, Told by the People Who Lived It
3. Would You Survive One Day in a Medieval Village?
4. Trapped in the Ice for Two Years: Life Inside Shackleton's Endurance
5. Life Inside the Dust Bowl: When the Sky Turned Black
6. Your First Day at Ellis Island in 1907
7. Life Inside a World War I Trench (no graphic footage)
8. The Hindenburg's Last Flight, From the Passengers' Seats
9. Would You Survive the Oregon Trail?
10. Life Inside the Building of the Panama Canal
11. Pompeii's Last Day, Hour by Hour
12. Life Inside a 1918 Flu Hospital (careful, family friendly)

## Free footage (only items whose rights are clear)
| Source | What | Access | Trust |
|---|---|---|---|
| US National Archives catalog | Government film and photos (WWII, newsreels, expeditions) | Free API, key by email to Catalog_API@nara.gov | Use only items marked "Unrestricted" |
| Wikimedia Commons | Public-domain paintings (medieval, ancient), old photos, some film | Free API, no key | Use only files whose license is Public domain / PD-* / CC0 |
| Internet Archive | Large film collection | Free API, no key | ONLY the FedFlix and US National Archives collections (other "public domain" marks are wrong: tested, a 2005 Pingu tape was marked PD) |
| Library of Congress | Photos and film | Blocked for scripts by a bot check | Not used (we never get around bot checks) |

Every picture and clip still goes through Claude's visual check (no gore, no text-heavy frames, right subject), as on the space channel.

## What the owner does
1. Create the channel in YouTube Studio (a new channel on the same Google account), name + handle above.
2. Email Catalog_API@nara.gov for a free read-only key (optional at first: Commons + Internet Archive work without one).
3. After the build: one browser sign-in so the agent can upload to the new channel.

## What the agent build involves (after Wednesday)
Copy ~/science-channel into ~/history-channel; replace the NASA picture search with the three sources above (rights filter first);
new style text, topic list, schedule and channel id; reuse voice, captions, fact check, render, upload, view learning and A/B kit.
Its own Task Scheduler task and lock port. Plan reviewed by Codex before building (claudex-loop), tests before the first upload.
