# Planeco lead intake

Reads a CSV of lead events, cleans it, scores each lead, assigns it to a sales rep and writes a file the CRM can import as it is.

- **Live app:** https://linimeanie.github.io/lead-intake-casestudy/ (Intake: upload a CSV, follow each lead to its rep's house, download the result. Learnings & score: what 3,200 past leads teach and how that becomes the score)
- **Command line:** one command, no dependencies beyond Node.js 18+

```bash
node bin/intake.js data/lead_events.csv output
```

This writes `output/crm_import.csv`, `output/rejected.csv`, `output/run_report.txt` and `output/state.json` (memory for the next run), plus the same two CSVs per work week in `output/weeks/week1_2026-11-16/` and so on. In the web app, pick "All weeks" or one week above the download cards.

Run it again later with a new file and the same output folder: people already imported are not imported again, and deletion requests for earlier leads are listed as actions for the CRM.

| Option | Meaning |
|---|---|
| `--fresh` | ignore earlier runs, start with an empty CRM |
| `--state <file>` | keep the memory somewhere else (default `<output>/state.json`) |
| `--team <file>` | a different sales team CSV (default `data/sales_team.csv`) |
| `--open-days <week\|n\|none>` | capacity as a weekly quota (default), or a lead counts as open for n days, or forever |

Other commands:

```bash
npm test          # 17 tests for the core logic (node --test, no installs)
npm run train     # re-learn the score from data/historical_leads.csv -> model/model.json
npm run serve     # open the web app locally on http://localhost:8000
```

## How it works

The program is five steps. The web app and the CLI run the same code in `src/`.

```
            CSV of events
                 |
  1 Clean    fold created/updated/deleted per lead, normalise, validate, drop test leads, merge the same person
  2 Score    win probability from historical leads -> keep the best leads the team can work this week
  3 Route    five business rules -> owner_rep_id, assigned_at_lisbon, assignment_reason
  4 Output   crm_import.csv, rejected.csv, run_report.txt
  5 State    seen events, people in the CRM, owners -> used by the next run
```

### 1 Clean (`src/clean.js`)
- Events are combined per `external_id` in delivery order. `lead.updated` overwrites only the fields it carries. `lead.deletion_requested` removes the lead.
- The same `event_id` twice (in this file or an earlier run) is processed once.
- Normalising: emails trimmed and lower-cased; phones to `+49…` (`0151…`, `0049…`, `+49 151 …` are the same); names in title case if typed in caps; languages and services mapped to codes (`Deutsch` → `de`, `Statik` → `structural`). CSVs with `;` and a BOM are read too.
- Rejected (with every reason, written to `rejected.csv`): missing first or last name; no valid email and no valid phone; test leads (names like Test/asdf, emails like `test@…` or `@test.de`, messages like "test bitte ignorieren").
- An invalid email is dropped, not fatal, if the phone works: the rep can still call.
- Unknown service does not throw a real lead away; it is routed to the queue.
- Missing or unknown language: read from the message text (simple word lists); with no clue, German is assumed for German leads, because every rep speaks it. Nobody checks languages by hand, and no lead waits on it.
- Same person: same normalised email or phone. The earliest lead stays, the others go into `merged_external_ids`, and empty fields are filled from them.

### 2 Score (`src/score.js`)
- Logistic regression on what we know at intake: project stage, channel, phone given, service, language. Trained on all 3,200 historical leads.
- Check: trained on the oldest 70%, tested on the newest 30%: AUC 0.75. Calibration on the same test leads: predicted 18.1% on average, 19.8% actually won; by tier hot 39% predicted / 43% actual, medium 18% / 21%, low 6% / 5%; Brier score 0.139 vs 0.159 for always guessing the average. Stored in `model.json` under `check.calibration`.
- The tier win rates (39%, 18%, 6%) are actual win rates: past leads grouped by their predicted score, then counted who signed.
- `lead_score` = estimated win probability. `expected_value_eur` = score × average won contract for that service (building permit 5,469, change of use 3,794, structural 2,691, fire safety 2,452).
- Not used: `minutes_to_first_contact` (only known after routing), weekend (no effect: 18.6% vs 18.5%), ad spend (cost, not lead quality).
- Priority from the score, and what it means (selection, in `src/pipeline.js`):
  - **hot** = 0.28 or more, the top 20% of past leads (won 39%): always pursued; most senior rep who can start first; if nobody has room, Caro's queue.
  - **medium** = 0.10 to 0.28 (won 18%): pursued only while a fitting rep still has quota that week. Leads are worked in weekly batches, best score first.
  - **low** = under 0.10, the bottom 30% (won 6%): not pursued. A rep's week is the scarce resource, and a hot lead wins six times as often.
  - No phone: the reason says "ask for phone" (missing phone cuts the odds to ×0.38).
- Not pursued leads go to `rejected.csv` as `not pursued: …` with their score, so marketing can nurture them. Partner leads are always pursued (rule 1 of the brief). The priority is written into `assignment_reason`.

### 3 Route (`src/route.js`)
1. `partner_api` leads always go to the partner manager (rep_06).
2. The rep must speak the language and cover the service.
3. Below the weekly quota and not absent. The quota is max_open_leads / 5 per working day, so an absent day lowers it (Moritz, absent Mon–Wed of week 2: 25 → 10). Hot leads are placed first, so they take the room and medium leads drop out.
4. Times are in Lisbon. If an eligible rep is working now, they get it. Out of hours, every eligible rep who starts on the next working day (Mon–Fri) counts as equally soon, so a rep who starts at 08:00 does not get every night and weekend lead. `assigned_at_lisbon` is when that rep can start.
5. Among the reps who can start first: hot → most senior; then lowest workload (used ÷ quota).

Nobody eligible → rep_06 with reason `queue: …`. This applies to every lead nobody can take (no rep for the language or service), and to hot leads when every fitting rep is full. A medium lead whose fitting reps are full is the only exception: it is not pursued (`rejected.csv`, `not pursued: medium score, no rep with room this week`), because we chose to fill the week with the best leads instead of a growing queue. rep_06 is not in the normal pool, because she already gets all partner leads and the queue.

### 5 State (`src/pipeline.js`)
`state.json` holds seen event ids, normalised email/phone of imported people, and owner + time of each lead. GDPR deletions keep only the id.

## Assumptions
- **Capacity is a weekly quota:** `max_open_leads` is how many leads a rep takes per work week, counted by the week the lead arrives in (Monday to Friday; a Saturday or Sunday lead counts for the next week). The data has no "lead closed" events, so a true open count is not possible. Other readings stay available: `--open-days 3` (a lead counts as open for 3 days) or `--open-days none`.
- **Batch per week:** selection looks at a whole week's leads at once, which works for a file. Running live every few minutes, the same rule becomes a score threshold per week, set from the expected volume.
- Reps work Monday to Friday; no public holidays.
- **Flags:** each run lists what a sales lead should check before the week starts: a rep with days off (lower quota), partner leads beyond the partner manager's quota (carried over), hot leads in the queue, medium leads with no room. They are in run_report.txt under FLAGS and in the web app at the prioritisation and final steps.
- Partner leads only ever go to the partner manager. She takes the highest scoring ones up to her weekly quota (30); the rest carry over to the next week and compete there, by score, with that week's new partner leads. Their score does not change, because it only uses facts known at intake (channel, stage, phone, service, language), not the lead's age. The reason says `carried over from the week of …` and the report counts them. A lead is never carried past the last week of the data: it goes to rejected.csv as `carried over to next week` and stays in state.json until the next run.
- Deletion of a lead imported in an earlier run cannot be done through an import file, so the report lists it under `ACTION: delete these leads from the CRM`. Same for updates to earlier leads.

## Result on the case file
648 events → 110 rows cleaned out (40 repeated, 14 missing last name, 4 test leads, 45 joined their lead, 7 deleted), 538 real leads scored (133 hot, 259 medium, 146 low). Selected 312 (expected value EUR 323k): all 133 hot, 178 medium and 1 partner lead with a low score. Not pursued: 141 low, 77 medium with no rep free that week; 8 partner leads carried over to next week. Per rep: Ferdinand 56, Moritz 41, Leo 46, Carla 46, Sarah 34, Caro 89 (all partner leads; no hot lead had to queue). 31 partner leads from week 2 did not fit Caro's quota of 30: the best 24 of them are worked in week 3. The 8 that still don't fit (7 of those plus 1 from week 3) are past the last week of the data, so they are carried over to next week: listed in rejected.csv for now and kept in state.json, and the next run puts them back into Caro's pool for the week of 7 December, where they compete by score with that week's new partner leads.

Per work week. Weeks are worked out from the file: a week is Monday to Friday, and a lead that arrives on Saturday or Sunday belongs to the next week, so each week bucket runs Saturday to Friday. The first week starts with the first lead, the last one ends with the last lead. Quotas: Ferdinand 25, Moritz 25 (10 in week 2, absent three days), Leo 20, Carla 20, Sarah 15, Caro 30.

| Rep | Week 1 (16–20 Nov) | Week 2 (21–27 Nov) | Week 3 (28 Nov – 1 Dec) |
|---|---|---|---|
| Ferdinand | 25 | 25 | 6 |
| Moritz | 25 | 10 (absent Mon–Wed) | 6 |
| Leo | 20 | 20 | 6 |
| Carla | 20 | 20 | 6 |
| Sarah | 15 | 15 | 4 |
| Caro (partners + queue, quota 30) | 29 | 30 | 30 (24 carried from week 2; 8 more carried over to next week) |

A later file continues the same weeks: the quota already used in a week is kept in `state.json`, so leads from 2 December are counted in week 3 together with the ones from this file.

The web app has a tab per week to replay the journey for that week alone.

## Before production
- Read events from the source and write to the CRM API instead of files; mark events as seen only after the CRM accepted them, so a crash means a retry, not a lost lead.
- State in a database, one run at a time (lock), run every few minutes on a scheduler. Unique `external_id` in the CRM as a second safety net.
- Use the CRM's real open/closed status for capacity; public holidays; absences from the HR calendar.
- Retrain the score monthly and watch that it still ranks well; send the expected value to Google/Meta as the conversion value.
- Alerts when the queue grows or a rep is over capacity; logs without personal data.

## Files
```
bin/intake.js     CLI
bin/train.js      learn the score -> model/model.json
src/              core: csv, clean, score, route, pipeline, time
index.html, app/  web app (static, runs the core in the browser)
data/             case data
test/             tests
```
