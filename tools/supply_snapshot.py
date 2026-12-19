#!/usr/bin/env python3
"""Monthly supply snapshot for a CCSM resource guide.

Fetches the published Google Sheet named in ../app.js and writes one
aggregate row per category to ../data/supply-snapshot.csv: how many
listings there are, how many a resident can actually call or visit
online, how many have Spanish, hours, and a permanent slug. Months
accumulate in the same file, so Looker Studio can blend supply against
GA4 demand on category + month ("contacts per listing" is the chart
this exists for).

    python3 tools/supply_snapshot.py            # live sheet, writes the CSV
    python3 tools/supply_snapshot.py --dry-run  # print only
    python3 tools/supply_snapshot.py --csv tests/fixtures/sample.csv
    python3 tools/supply_snapshot.py --self-test

Standard library only; nothing to install. See SUPPLY-SNAPSHOT.md in
this folder for column meanings, the Looker blend, and which output is
safe to share.

Two outputs, kept apart on purpose:

* data/supply-snapshot.csv holds counts only. No listing names, no
  phone numbers, no domestic violence detail of any kind beyond that
  category's totals, so it's safe to hand to city staff as-is. Small
  numbers are printed as they are; nothing is suppressed.
* The validation report prints to the console (or to --report FILE,
  if asked) and names the problem rows, domestic violence listings
  included, because a broken shelter row still needs fixing in the
  sheet. That report is for staff eyes. Don't commit it or share it.

The counting mirrors app.js exactly, not what the sheet looks like it
says. A phone cell with fewer than three digits doesn't render a Call
button, so it doesn't count as a phone. A "javascript:" website is
dropped by normalizeWebsiteUrl, so it doesn't count either. A slug
that's invalid, too long, or already claimed by an earlier row is
ignored by buildSlugs, so with_slug only counts slugs the guide
actually uses. FIELD_ALIASES, CATEGORY_ALIASES, normalizeCategoryValue
(including the domestic violence typo tolerance), the CSV parser, and
the slug rules below are ports of the app.js originals. If app.js
changes any of them, change this file in the same piece of work, or the
snapshot starts disagreeing with what residents see.

This file is identical in the Santa Monica and Red Tail repos. The
sheet URL and guide name come from app.js at run time, so there's one
source of truth per repo and nothing to keep in sync by hand here.
"""

import argparse
import csv
import io
import re
import sys
import unicodedata
import urllib.error
import urllib.request
from datetime import date
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
APP_JS = REPO / "app.js"
DEFAULT_OUTPUT = REPO / "data" / "supply-snapshot.csv"

COLUMNS = [
    "snapshot_date",
    "snapshot_month",
    "guide",
    "category",
    "listings",
    "with_phone",
    "with_website",
    "with_neither",
    "with_spanish_name_and_description",
    "with_hours",
    "with_slug",
]

# ─── Ports from app.js. Keep these in step with the originals. ───────────

# app.js MAX_CSV_BYTES: past this many characters the guide refuses the
# sheet outright, so a snapshot over the line means the site is down.
MAX_CSV_CHARS = 500000

FIELD_ALIASES = {
    "name": ["name", "resource name", "program name", "organization name", "org name"],
    "name_es": ["name_es", "name es", "resource name es", "resource name spanish", "program name es", "nombre", "nombre_es"],
    "category": ["category", "service category", "type", "service type"],
    "description": ["description", "service description", "summary", "details"],
    "description_es": ["description_es", "description es", "service description es", "descripcion", "descripcion_es"],
    "address": ["address", "location", "street address"],
    "address_es": ["address_es", "address es", "direccion", "direccion_es", "dirección"],
    "phone": ["phone", "phone number", "telephone", "contact phone"],
    "website": ["website", "web site", "url", "link"],
    "hours": ["hours", "service hours", "open hours", "availability"],
    "hours_es": ["hours_es", "hours es", "horario", "horario_es", "horarios"],
    "notes": ["notes", "note", "eligibility", "requirements", "instructions"],
    "notes_es": ["notes_es", "notes es", "eligibility es", "requirements es", "notas", "notas_es"],
    "tags": ["tags", "tag", "highlights", "quick tags", "quick_tag", "quick tags"],
    "tags_es": ["tags_es", "tags es", "tag es", "highlights es", "etiquetas", "etiquetas_es"],
    "slug": ["slug", "share key", "link key", "url key"],
}

CATEGORY_ALIASES = {
    "food": "Food",
    "food pantry": "Food",
    "food pantries": "Food",
    "groceries": "Food",
    "grocery": "Food",
    "mental": "Mental",
    "mental health": "Mental",
    "counseling": "Mental",
    "rental": "Rental",
    "rental assistance": "Rental",
    "eviction": "Rental",
    "legal": "Legal",
    "legal aid": "Legal",
    "benefits": "Benefits",
    "public benefits": "Benefits",
    "transportation": "Transportation",
    "transport": "Transportation",
    "education": "Education",
    "employment": "Employment",
    "jobs": "Employment",
    "childcare": "Childcare",
    "child care": "Childcare",
    "youth": "Youth",
    "seniors": "Seniors",
    "senior": "Seniors",
    "housing": "Housing",
    "disability": "Disability",
    "disabilities": "Disability",
    "medical": "Medical",
    "healthcare": "Medical",
    "health": "Medical",
    "domestic violence": "Domestic Violence",
}

# app.js CATEGORY_ORDER, plus "Other", which the guide always sorts last.
# These are also the only categories with tiles, colors, and labels; a
# sheet value that normalizes to anything else is an unknown category.
CATEGORY_ORDER = [
    "Food", "Rental", "Housing", "Medical", "Domestic Violence", "Mental",
    "Benefits", "Seniors", "Disability", "Legal", "Childcare", "Youth",
    "Employment", "Transportation", "Education",
]
KNOWN_CATEGORIES = CATEGORY_ORDER + ["Other"]

SHEET_SLUG_PATTERN = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
SHEET_SLUG_MAX = 40

PRIVATE_CATEGORY_PHRASES = [
    "domestic violence", "domestic abuse", "intimate partner violence",
    "violencia domestica", "violencia de pareja", "abuso domestico",
]


def fold_private_text(value):
    """app.js foldPrivateText."""
    decomposed = unicodedata.normalize("NFD", str(value or ""))
    without_marks = "".join(c for c in decomposed if not 0x0300 <= ord(c) <= 0x036F)
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9]+", " ", without_marks.lower()).strip())


def private_edit_distance(a, b):
    """app.js privateEditDistance."""
    previous = list(range(len(b) + 1))
    for i in range(1, len(a) + 1):
        current = [i]
        for j in range(1, len(b) + 1):
            current.append(min(
                previous[j] + 1,
                current[j - 1] + 1,
                previous[j - 1] + (0 if a[i - 1] == b[j - 1] else 1),
            ))
        previous = current
    return previous[len(b)]


def is_domestic_violence_category(value):
    """app.js isDomesticViolenceCategory, typo tolerance included."""
    folded = fold_private_text(value)
    if not folded:
        return False
    if re.search(r"\b(dv|ipv)\b", folded):
        return True
    if any(phrase in folded for phrase in PRIVATE_CATEGORY_PHRASES):
        return True
    return any(
        private_edit_distance(folded, phrase) <= 3
        for phrase in ["domestic violence", "violencia domestica"]
    )


def normalize_key(value):
    """app.js normalizeKey."""
    return re.sub(r"\s+", " ", re.sub(r"[_-]+", " ", str(value or "").strip().lower()))


def get_raw_field(resource, key):
    """app.js getRawField: exact header first, then a normalized scan."""
    direct = resource.get(key)
    if direct is not None and str(direct).strip():
        return str(direct).strip()
    target = normalize_key(key)
    for field_name, value in resource.items():
        if normalize_key(field_name) == target and str(value or "").strip():
            return str(value).strip()
    return ""


def normalize_category_value(value):
    """app.js normalizeCategoryValue. Note there's no "other" alias in
    app.js, so a lowercase "other" stays "other" and shows up here as an
    unknown category. That's the guide's behavior too, broken tile and all."""
    cleaned = str(value or "").strip()
    if not cleaned:
        return "Other"
    canonical = CATEGORY_ALIASES.get(normalize_key(cleaned))
    if canonical:
        return canonical
    if is_domestic_violence_category(cleaned):
        return "Domestic Violence"
    return cleaned


def normalize_resource(resource):
    """app.js normalizeResource."""
    normalized = {}
    for field, aliases in FIELD_ALIASES.items():
        value = ""
        for alias in [field, *aliases]:
            value = get_raw_field(resource, alias)
            if value:
                break
        normalized[field] = value
    normalized["category"] = normalize_category_value(normalized["category"])
    return normalized


def parse_csv_rows(text):
    """app.js parseCSV's tokenizer, ported rather than swapped for the csv
    module, because the two disagree on stray quotes and the guide is the
    one residents see. Returns raw rows; header handling is separate so
    validation can still see the rows the guide drops."""
    rows, row, cell, in_quotes = [], [], "", False
    i = 0
    while i < len(text):
        char = text[i]
        nxt = text[i + 1] if i + 1 < len(text) else ""
        if char == '"':
            if in_quotes and nxt == '"':
                cell += '"'
                i += 1
            else:
                in_quotes = not in_quotes
            i += 1
            continue
        if char == "," and not in_quotes:
            row.append(cell)
            cell = ""
            i += 1
            continue
        if char in "\n\r" and not in_quotes:
            if char == "\r" and nxt == "\n":
                i += 1
            row.append(cell)
            rows.append(row)
            row, cell = [], ""
            i += 1
            continue
        cell += char
        i += 1
    if cell or row:
        row.append(cell)
        rows.append(row)
    return rows


def normalize_website_url(url):
    """app.js normalizeWebsiteUrl. A bare domain counts; any scheme that
    isn't http(s) is dropped, so the card shows no website button."""
    trimmed = str(url).strip()
    if not trimmed:
        return ""
    if re.match(r"^https?://", trimmed, re.I):
        return trimmed
    if re.match(r"^[a-z]+:", trimmed, re.I):
        return ""
    return f"https://{trimmed}"


def usable_phone(raw):
    """The card's rule in app.js: fewer than three digits (JavaScript \\d,
    so ASCII only) and there's nothing to dial, so no Call button."""
    return len(re.sub(r"[^0-9]", "", raw)) >= 3


def category_rank(category):
    """app.js categoryRank: Other last, unknown categories just before it."""
    if category == "Other":
        return float("inf")
    return CATEGORY_ORDER.index(category) if category in CATEGORY_ORDER else len(CATEGORY_ORDER)


# ─── Reading the sheet ────────────────────────────────────────────────────


def read_app_js(path=APP_JS):
    """Sheet URL and guide name from app.js, the one source of truth."""
    source = path.read_text(encoding="utf-8")
    url = re.search(r"const\s+SHEET_URL\s*=\s*'([^']+)'", source)
    if not url:
        sys.exit(f"Couldn't find SHEET_URL in {path}. Has app.js changed shape?")
    title = re.search(r"siteTitle:\s*'([^']+)'", source)
    return url.group(1), (title.group(1) if title else "Resource Guide")


def fetch_sheet(url):
    request = urllib.request.Request(url, headers={"User-Agent": "ccsm-supply-snapshot"})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.read().decode("utf-8-sig")
    except (urllib.error.URLError, TimeoutError, UnicodeDecodeError) as error:
        sys.exit(f"Couldn't fetch the sheet ({error}). Nothing was written.")


class Sheet:
    """A parsed sheet: what the guide renders, plus what it silently drops."""

    def __init__(self, text):
        self.char_count = len(text)
        rows = parse_csv_rows(text)
        if not rows:
            sys.exit("The sheet came back empty. Nothing was written.")
        self.headers = [value.strip() for value in rows[0]]
        header_key = "|".join(self.headers).lower()
        self.listings = []       # (sheet row number, normalized resource)
        self.nameless = []       # (row number, raw values) the guide drops
        self.raw_categories = {} # row number -> category cell before aliases
        for index, values in enumerate(rows[1:], start=2):
            # app.js skips repeats of the header row, which File > Import >
            # Append leaves behind. Blank rows vanish there too.
            if "|".join(v.strip() for v in values).lower() == header_key:
                continue
            if not any(v.strip() for v in values):
                continue
            obj = {}
            for position, header in enumerate(self.headers):
                obj[header] = (values[position] if position < len(values) else "").strip()
            resource = normalize_resource(obj)
            if resource["name"]:
                self.listings.append((index, resource))
                self.raw_categories[index] = next(
                    (v for v in (get_raw_field(obj, a) for a in ["category", *FIELD_ALIASES["category"]]) if v),
                    "",
                )
            else:
                self.nameless.append((index, values))

    def honored_slugs(self):
        """buildSlugs' first pass: a sheet slug counts only when it's clean,
        short enough, and no earlier row claimed it. Returns row -> slug."""
        honored, claimed = {}, set()
        for row, resource in self.listings:
            wanted = resource["slug"].lower()
            if SHEET_SLUG_PATTERN.match(wanted) and len(wanted) <= SHEET_SLUG_MAX and wanted not in claimed:
                honored[row] = wanted
                claimed.add(wanted)
        return honored


# ─── Counting ─────────────────────────────────────────────────────────────


def snapshot_rows(sheet, guide, when):
    honored = sheet.honored_slugs()
    counts, seen_order = {}, []
    for row, resource in sheet.listings:
        category = resource["category"] or "Other"
        if category not in counts:
            counts[category] = dict.fromkeys(COLUMNS[4:], 0)
            seen_order.append(category)
        tally = counts[category]
        phone = usable_phone(resource["phone"])
        website = bool(normalize_website_url(resource["website"]))
        tally["listings"] += 1
        tally["with_phone"] += phone
        tally["with_website"] += website
        tally["with_neither"] += not phone and not website
        tally["with_spanish_name_and_description"] += bool(
            resource["name_es"] and resource["description_es"]
        )
        tally["with_hours"] += bool(resource["hours"])
        tally["with_slug"] += row in honored
    # Guide order, with unknown categories keeping sheet order before Other.
    ordered = sorted(seen_order, key=lambda c: (category_rank(c), seen_order.index(c)))
    return [
        {
            "snapshot_date": when.isoformat(),
            "snapshot_month": when.replace(day=1).isoformat(),
            "guide": guide,
            "category": category,
            **counts[category],
        }
        for category in ordered
    ]


def write_snapshot(path, new_rows):
    """Append this month, replacing it if it's already there. Running the
    script twice in a month is a correction, not a second observation, and
    duplicated months would silently double supply in every Looker blend."""
    month, guide = new_rows[0]["snapshot_month"], new_rows[0]["guide"]
    existing = []
    if path.exists() and path.stat().st_size:
        with path.open(newline="", encoding="utf-8") as handle:
            reader = csv.DictReader(handle)
            if reader.fieldnames != COLUMNS:
                sys.exit(
                    f"{path} has columns {reader.fieldnames}, not the ones this "
                    "script writes. Move it aside or fix its header first; "
                    "nothing was written."
                )
            existing = list(reader)
    kept = [r for r in existing if not (r["snapshot_month"] == month and r["guide"] == guide)]
    replaced = len(existing) - len(kept)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=COLUMNS, lineterminator="\n")
        writer.writeheader()
        writer.writerows(kept + new_rows)
    return replaced


# ─── Validation ───────────────────────────────────────────────────────────
# Staff-facing and local. Names appear here, domestic violence listings
# included, because somebody has to find the row in the sheet and fix it.

# Fields whose absence breaks the guide outright, versus fields a sheet
# can legitimately lack for a while (Red Tail had no slug column at first).
CORE_FIELDS = ["name", "category", "description", "phone", "website"]


def describe(row, resource):
    return f"row {row}: {resource['name']} [{resource['category']}]"


def validate(sheet):
    problems = []  # (heading, [lines])

    def section(heading, lines):
        if lines:
            problems.append((heading, lines))

    if sheet.char_count > MAX_CSV_CHARS:
        section("Sheet too large for the guide", [
            f"{sheet.char_count:,} characters against MAX_CSV_BYTES "
            f"{MAX_CSV_CHARS:,}. The guide refuses a sheet this size, so "
            "residents are seeing the outage panel, not these listings."
        ])

    # Columns. A renamed header empties a field sitewide with no signal in
    # the guide, so say which fields no header feeds, and which headers
    # feed nothing. Those two lists together usually spell the rename.
    normalized_headers = {normalize_key(h) for h in sheet.headers if h}
    missing_core, missing_rest = [], []
    for field, aliases in FIELD_ALIASES.items():
        if not any(normalize_key(a) in normalized_headers for a in [field, *aliases]):
            (missing_core if field in CORE_FIELDS else missing_rest).append(field)
    section("Missing columns the guide needs", [
        f"no header feeds '{field}' (app.js accepts: {', '.join(FIELD_ALIASES[field])})"
        for field in missing_core
    ])
    section("Missing optional columns", [
        f"no header feeds '{field}'" for field in missing_rest
    ])
    known = {normalize_key(a) for f, aliases in FIELD_ALIASES.items() for a in [f, *aliases]}
    section("Headers the guide doesn't recognize (a rename usually looks like this)", [
        f"column {i}: {h!r}" for i, h in enumerate(sheet.headers, 1)
        if h and normalize_key(h) not in known
    ])
    seen, repeated = set(), []
    for header in sheet.headers:
        if header and header in seen:
            repeated.append(header)
        seen.add(header)
    section("Repeated headers (the later column wins, the earlier one is invisible)", [
        repr(h) for h in sorted(set(repeated))
    ])

    section("Rows with no name (the guide drops these silently)", [
        f"row {row}: {' | '.join(v.strip() for v in values if v.strip())[:160]}"
        for row, values in sheet.nameless
    ])

    by_name = {}
    for row, resource in sheet.listings:
        by_name.setdefault(re.sub(r"\s+", " ", resource["name"]).casefold(), []).append((row, resource))
    section("Duplicate names (analytics rows merge; share links can swap when rows move)", [
        "; ".join(describe(r, res) for r, res in group)
        for group in by_name.values() if len(group) > 1
    ])

    unknown = {}
    for row, resource in sheet.listings:
        if resource["category"] not in KNOWN_CATEGORIES:
            unknown.setdefault(resource["category"], []).append((row, resource))
    section("Unknown categories (no tile color, icon, or Spanish label)", [
        f"{category!r} (sheet says {sheet.raw_categories.get(group[0][0], category)!r}): "
        + "; ".join(f"row {r}: {res['name']}" for r, res in group)
        for category, group in unknown.items()
    ])

    honored = sheet.honored_slugs()
    by_slug, invalid = {}, []
    for row, resource in sheet.listings:
        wanted = resource["slug"].lower()
        if not wanted:
            continue
        by_slug.setdefault(wanted, []).append((row, resource))
        if not SHEET_SLUG_PATTERN.match(wanted):
            invalid.append(f"{describe(row, resource)} — slug {resource['slug']!r} "
                           "isn't lowercase letters, digits, and single hyphens")
        elif len(wanted) > SHEET_SLUG_MAX:
            invalid.append(f"{describe(row, resource)} — slug {resource['slug']!r} "
                           f"is {len(wanted)} characters, over the {SHEET_SLUG_MAX} limit")
    section("Invalid slugs (ignored; the listing falls back to an automatic key)", invalid)
    section("Duplicate slugs (the first row keeps the key, the rest fall back)", [
        f"{slug!r}: " + "; ".join(describe(r, res) for r, res in group)
        for slug, group in by_slug.items() if len(group) > 1
    ])

    no_contact, odd_phone, dead_website = [], [], []
    for row, resource in sheet.listings:
        phone, website = usable_phone(resource["phone"]), bool(normalize_website_url(resource["website"]))
        if not phone and not website:
            no_contact.append(describe(row, resource))
        digits = re.sub(r"[^0-9]", "", resource["phone"])
        if resource["phone"] and not phone:
            odd_phone.append(f"{describe(row, resource)} — phone {resource['phone']!r} "
                             "has under three digits, so no Call button renders")
        elif phone and len(digits) not in (3, 7, 10, 11):
            # normalizePhoneHref keeps every digit, so an extension or a
            # second number in the cell becomes one undialable string.
            odd_phone.append(f"{describe(row, resource)} — phone {resource['phone']!r} "
                             f"dials as {len(digits)} digits ({digits}); an extension "
                             "or a second number in the cell usually causes this")
        if resource["website"] and not website:
            dead_website.append(f"{describe(row, resource)} — website {resource['website']!r} "
                                "has a scheme the guide drops, so no website button renders")
    section("Listings a resident can't contact at all", no_contact)
    section("Phone cells that won't dial cleanly", odd_phone)
    section("Website cells the guide drops", dead_website)
    return problems


def render(rows, problems, source):
    lines = [f"Supply snapshot — {rows[0]['guide']}, {rows[0]['snapshot_date']} ({source})", ""]
    width = max(len(r["category"]) for r in rows)
    lines.append(f"{'category':<{width}}  listings  phone  website  neither  Spanish  hours  slug")
    for r in rows:
        lines.append(
            f"{r['category']:<{width}}  {r['listings']:>8}  {r['with_phone']:>5}  "
            f"{r['with_website']:>7}  {r['with_neither']:>7}  "
            f"{r['with_spanish_name_and_description']:>7}  {r['with_hours']:>5}  {r['with_slug']:>4}"
        )
    total = {c: sum(r[c] for r in rows) for c in COLUMNS[4:]}
    lines.append(
        f"{'TOTAL':<{width}}  {total['listings']:>8}  {total['with_phone']:>5}  "
        f"{total['with_website']:>7}  {total['with_neither']:>7}  "
        f"{total['with_spanish_name_and_description']:>7}  {total['with_hours']:>5}  {total['with_slug']:>4}"
    )
    lines += ["", "Validation — staff eyes only, this names rows. "
                  "The CSV holds counts and is the shareable file."]
    if not problems:
        lines.append("  Nothing flagged.")
    for heading, items in problems:
        lines.append(f"\n{heading} ({len(items)}):")
        lines += [f"  - {item}" for item in items]
    return "\n".join(lines)


# ─── Self-test ────────────────────────────────────────────────────────────

def self_test():
    import tempfile

    checks = []

    def check(label, condition):
        checks.append((label, bool(condition)))

    # Aliases, the DV typo net, and lowercase "other" staying unknown.
    check("food pantry -> Food", normalize_category_value("Food Pantry") == "Food")
    check("DV -> Domestic Violence", normalize_category_value("DV") == "Domestic Violence")
    check("Domestic Violance -> Domestic Violence",
          normalize_category_value("Domestic Violance") == "Domestic Violence")
    check("Violencia doméstica -> Domestic Violence",
          normalize_category_value("Violencia doméstica") == "Domestic Violence")
    check("blank -> Other", normalize_category_value("  ") == "Other")
    check("lowercase other stays unknown, as in app.js",
          normalize_category_value("other") == "other")
    check("Employment isn't caught by the typo net",
          normalize_category_value("Employment") == "Employment")

    sample = (
        "Resource Name,nombre,Service Category,description,descripcion,Phone Number,URL,hours,slug\n"
        "Pantry One,Despensa Uno,food pantry,Food.,Comida.,(310) 555-0100,example.org,Mon 9-5,pantry\n"
        "Pantry Two,,Food,Food.,,,https://example.org,,pantry\n"
        "Quiet House,,DV,Stay.,,(800) 555-0101,,24/7,Bad Key!\n"
        "No Contact Clinic,,Medical,Care.,,Call the office,javascript:x,,\n"
        "Extension Line,,Legal,Help.,,310-555-0100 ext. 123,https://example.org,Mon,\n"
        "Mystery Program,,other,Things.,,(310) 555-0102,https://example.org,Mon,\n"
        ",,Food,Nameless row.,,(310) 555-0103,,,\n"
        "Resource Name,nombre,Service Category,description,descripcion,Phone Number,URL,hours,slug\n"
    )
    sheet = Sheet(sample)
    check("header repeat and nameless row dropped from listings", len(sheet.listings) == 6)
    check("nameless row still reported", len(sheet.nameless) == 1 and sheet.nameless[0][0] == 8)
    rows = snapshot_rows(sheet, "Test Guide", date(2026, 12, 18))
    by_category = {r["category"]: r for r in rows}
    check("alias headers feed the fields", by_category["Food"]["listings"] == 2)
    check("Spanish needs name and description",
          by_category["Food"]["with_spanish_name_and_description"] == 1)
    check("only the first claimant of a slug counts", by_category["Food"]["with_slug"] == 1)
    check("invalid slug doesn't count", by_category["Domestic Violence"]["with_slug"] == 0)
    check("undialable phone + javascript website = neither",
          by_category["Medical"]["with_neither"] == 1)
    check("bare domain counts as a website", by_category["Food"]["with_website"] == 2)
    check("unknown category sorts before Other and keeps its own row",
          "other" in by_category)
    headings = " ".join(h for h, _ in validate(sheet))
    for expected in ["Duplicate slugs", "Invalid slugs", "Unknown categories",
                     "no name", "can't contact", "won't dial", "guide drops"]:
        check(f"validation flags {expected!r}", expected in headings)

    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "supply-snapshot.csv"
        write_snapshot(path, rows)
        write_snapshot(path, snapshot_rows(sheet, "Test Guide", date(2026, 12, 28)))
        written = list(csv.DictReader(io.StringIO(path.read_text())))
        check("rerunning a month replaces it instead of duplicating",
              len(written) == len(rows) and written[0]["snapshot_date"] == "2026-12-28")
        write_snapshot(path, snapshot_rows(sheet, "Test Guide", date(2027, 1, 5)))
        check("a new month accumulates",
              len(list(csv.DictReader(io.StringIO(path.read_text())))) == 2 * len(rows))
        check("the CSV names no listing", "Quiet House" not in path.read_text()
              and "Pantry One" not in path.read_text())

    failed = [label for label, ok in checks if not ok]
    for label, ok in checks:
        print(f"{'ok  ' if ok else 'FAIL'} {label}")
    print(f"\n{len(checks) - len(failed)}/{len(checks)} checks passed.")
    return 1 if failed else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--csv", type=Path, help="read a local CSV instead of the live sheet "
                        "(prints only, unless --output says where to write)")
    parser.add_argument("--output", type=Path, help=f"snapshot CSV (default {DEFAULT_OUTPUT})")
    parser.add_argument("--date", help="snapshot date, YYYY-MM-DD (default today). "
                        "The month it falls in is the month replaced or added.")
    parser.add_argument("--guide", help="guide name (default: siteTitle from app.js)")
    parser.add_argument("--report", type=Path, help="also write the validation report here. "
                        "It names rows, so keep it out of the repo.")
    parser.add_argument("--dry-run", action="store_true", help="print, write nothing")
    parser.add_argument("--self-test", action="store_true", help="run the built-in checks and exit")
    args = parser.parse_args()

    if args.self_test:
        return self_test()

    url, guide = read_app_js()
    guide = args.guide or guide
    when = date.fromisoformat(args.date) if args.date else date.today()
    if args.csv:
        text, source = args.csv.read_text(encoding="utf-8-sig"), str(args.csv)
    else:
        text, source = fetch_sheet(url), "live sheet from app.js SHEET_URL"

    sheet = Sheet(text)
    if not sheet.listings:
        sys.exit("No listings with a name came back. Nothing was written — "
                 "check whether a column was renamed.")
    rows = snapshot_rows(sheet, guide, when)
    report = render(rows, validate(sheet), source)
    print(report)

    if args.report:
        args.report.write_text(report + "\n", encoding="utf-8")
        print(f"\nValidation report written to {args.report} (staff eyes; don't commit it).")

    # A fixture run shouldn't be able to pollute the real history by
    # accident, so --csv writes only when --output names a destination.
    output = args.output or (None if args.csv else DEFAULT_OUTPUT)
    if args.dry_run or output is None:
        print("\nNothing written" + (" (--dry-run)." if args.dry_run else
              " (--csv prints only; pass --output to write somewhere)."))
        return 0
    replaced = write_snapshot(output, rows)
    print(f"\nWrote {len(rows)} category rows for {rows[0]['snapshot_month'][:7]} to {output}"
          + (f", replacing {replaced} rows already there for that month." if replaced else "."))
    return 0


if __name__ == "__main__":
    sys.exit(main())
