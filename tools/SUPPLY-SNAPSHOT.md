# Monthly supply snapshot

`tools/supply_snapshot.py` counts what the guide actually offers, once a month, so demand from GA4 can be read against supply. GA4 knows how many people tapped Call in Rental. It doesn't know Rental had nine listings, one of them with no phone number. Contacts per listing is the chart that moves a city conversation, and this script is the half GA4 can't see.

This file and the script are identical in the Santa Monica and Red Tail repos. The script reads the sheet URL and guide name out of `app.js` at run time, so each repo snapshots its own sheet without anything here needing to differ.

## Running it

```sh
python3 tools/supply_snapshot.py             # live sheet, updates data/supply-snapshot.csv
python3 tools/supply_snapshot.py --dry-run   # print the counts and flags, write nothing
python3 tools/supply_snapshot.py --csv tests/fixtures/sample.csv   # a local file, print only
python3 tools/supply_snapshot.py --self-test # built-in checks, no network
```

Python 3 standard library only, nothing to install. A few options are worth knowing:

- `--date 2027-01-05` records the snapshot under that date instead of today. The month it falls in is the month that gets added or replaced, which is how you'd backfill a run you made a few days late.
- `--csv FILE` prints only, unless you also pass `--output`. A fixture run shouldn't be able to pollute the real history by accident.
- `--report FILE` also saves the validation report to a file. Read the sharing section below before you put that file anywhere near the repo.

**Running it twice in the same month replaces that month's rows** and says so. A second run is a correction, not a second observation, and duplicated months would silently double supply in every chart built on this. Other months, and the other guide if two guides ever share a file, stay untouched.

**Nothing schedules this yet.** There's no cron, no GitHub Action, and no reminder; somebody runs it by hand, ideally in the first few days of the month, and commits the CSV. If a month gets missed, it stays missed. The published sheet has no history this script can reach, so don't backfill a missed month from today's sheet and label it with last month's date. A gap in the chart is honest; a reconstructed month isn't. Wiring this into the monthly aggregate archive, or a scheduled job that opens the change for review rather than pushing it, is the obvious next step and hasn't been decided.

## What each column means

One row per category per month, in `data/supply-snapshot.csv`. Categories come out in the guide's tile order, with unknown categories in sheet order just before Other, the same order residents see.

| Column | Meaning |
|---|---|
| `snapshot_date` | The day the sheet was read. This is the honest date; a snapshot run on the 18th describes the 18th, not the whole month. |
| `snapshot_month` | The first of that month (`2026-12-01`), so Looker Studio treats it as a date and can join on it. |
| `guide` | `siteTitle` from `app.js`, so the two guides' files can never be confused for each other. |
| `category` | The normalized category key — `Food`, `Domestic Violence`, `Mental` — exactly as `app.js` stamps it on cards and GA4 receives it. Not the display label ("Food support"), because the blend needs the key. |
| `listings` | Rows the guide renders: a name is present, header repeats and blank rows excluded. |
| `with_phone` | Listings whose card shows a Call button. The card needs at least three digits, so "Email hotline via website" doesn't count, and 211 and 988 do. |
| `with_website` | Listings whose card shows a website button. A bare domain counts; a scheme that isn't http or https is dropped by the guide and doesn't. |
| `with_neither` | Listings a resident can't contact from the card at all. This is the number no analytics event can ever capture, because the click was never possible. |
| `with_spanish_name_and_description` | Both `name_es` and `description_es` present. Both, not either: a translated name over an English description isn't Spanish coverage. |
| `with_hours` | The `hours` field is filled in. This is the English field specifically, since that's what the English card shows; a listing with only `hours_es` would count as missing here. |
| `with_slug` | Listings whose sheet slug the guide actually uses. An invalid slug, one over 40 characters, or one an earlier row already claimed falls back to an automatic key, so it doesn't count. |

The counting mirrors `app.js` rather than taking the sheet at face value, and that distinction is the whole design. The script ports `FIELD_ALIASES`, `CATEGORY_ALIASES`, `normalizeCategoryValue` with its domestic violence typo tolerance, the CSV tokenizer, `normalizeWebsiteUrl`, the card's phone rule, and `buildSlugs`' first pass. So a category typed as "DV", "Domestic Violance", or "Violencia doméstica" counts under Domestic Violence here for the same reason it renders there, and a lowercase "other" stays an unknown category here because `app.js` has no alias for it and gives it a broken tile.

Two consequences are worth stating plainly. A survivor legal clinic filed under Legal counts under Legal, because that's its category in the guide and in GA4; the script doesn't reclassify private listings the way analytics withholding does. And if `app.js` ever changes an alias, the phone rule, or the slug rules, this script has to change in the same piece of work, or the snapshot starts disagreeing with what residents see. The script's header says so too.

Real counts throughout, small ones included. Nothing gets suppressed or rounded because a category has three listings.

## Which output is safe to share

**`data/supply-snapshot.csv` is the shareable file.** It holds counts only — no listing names, no phone numbers, no addresses, and no domestic violence detail beyond that category's totals. It's safe to hand to city staff or a funder as-is, and it's meant to be committed.

**The validation report is staff eyes only.** It prints to the console, and it names problem rows with their sheet row numbers, domestic violence listings included, because a broken shelter row still needs somebody to find it and fix it. Don't commit it, don't paste it into a deck, and if you save it with `--report`, save it outside the repo. These repos publish to GitHub Pages, so a committed report would be a public page.

## What the validation flags

Nothing else checks the sheet, so the script doubles as the sheet validation report the December 2026 code audit asked for. It flags missing columns (split into ones the guide needs and optional ones), headers the guide doesn't recognize, repeated headers, rows with no name, duplicate names, unknown categories, invalid and duplicate slugs, listings with no way to contact them, phone cells that won't dial cleanly, website cells the guide drops, and a sheet that's grown past the size `app.js` will accept at all.

A few of those deserve a word. A renamed column empties a field sitewide with no signal in the guide, and it shows up here as a pair: a field no header feeds, next to a header that feeds nothing. Duplicate names matter beyond tidiness, since analytics rows merge and an already-shared link can start opening the other listing when rows move. A phone cell like `310-555-0100 ext. 123` renders a Call button that dials thirteen digits, because the guide keeps every digit; the script can't fix that, but it can point at the row. Not every flag is a mistake, either. An online-only listing whose phone cell says "Email hotline via website" will be flagged every month, correctly, in the narrow sense that it has no Call button. Read the flags; don't chase zero.

Row numbers are sheet rows, counting the header as row 1, so they match what you see in Google Sheets.

## Blending it in Looker Studio

Add `data/supply-snapshot.csv` as a data source (a Google Sheets import or a CSV upload both work; a Sheets import is easier to refresh monthly). Then blend it with the guide's GA4 property on two keys:

- **Category:** the CSV's `category` against GA4's `resource_category`. They match by construction, since both come from the same normalized key. Watch for GA4 rows like `(not set)` or `Resident Services`, which have no supply row and shouldn't; use a left outer join from the GA4 side if you want those visible, and treat `(not set)` as a bug report rather than a category.
- **Month:** the CSV's `snapshot_month` is a real date, the first of the month. GA4's built-in "Year month" is a `YYYYMM` string and won't join to it directly. In the GA4 source, add a calculated field that truncates the date to the month — `DATETIME_TRUNC(Date, MONTH)` — and join on that.

One trap matters more than the mechanics. Supply is one observation per category per month, while GA4 events are many. If you blend event-level demand straight against the snapshot and then sum `listings`, you'll multiply supply by the number of events. Aggregate GA4 to category + month first, or set the supply metrics to average rather than sum in the blended source, and check the first chart by hand against the CSV. Contacts per listing is then contact clicks divided by `listings`, with both raw counts printed next to it, because a ratio built on six clicks shouldn't travel without the six.

Supply also isn't a monthly total in the way clicks are. It's a level, read on one day. Chart it as a line or a monthly bar, never as a quarter's sum, and don't read a mid-month snapshot as describing the whole month — `snapshot_date` is there so a screenshot can't lose that context.

Keep the two communities apart. One report per guide, pointed at that guide's property and that guide's CSV. A combined number would be precise about nothing.
