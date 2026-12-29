# `src/data/nationalRail/`: the station list

The only place the National Rail station list is kept in code. Everything
else (Firestore `railStations`, SQLite, the Syncer's code list, the website's
station facts) is built from it by scripts. Whole picture:
`docs/national-rail/HANDOVER.md`.

## `stations.json`

- **Shape:** `{ meta, stations: [...], unmatched: [...] }`. Each station row:
  `naptanId` (`9100` + TIPLOC), `tiploc`, `crs`, `name`, `shortName`,
  `locality`, `country`, `lat`, `lon`, and for 9 Elizabeth line stops a TfL doc
  to inherit coordinates from. `unmatched` lists NaPTAN stops with no CRS code.
- **Sources** (`meta.sources`): NaPTAN area 910 from the Department for
  Transport (id, name, position, locality), a public CRS code list, and
  Wikidata as an independent check of the codes. Built 2026-07-22, refreshed
  from NaPTAN on 2026-12-26 (`meta.refreshed`).
- **Counts:** 2,651 rows, 2,611 distinct CRS codes (one doc per code; a code
  with several NaPTAN entries, like Clapham Junction's five, becomes one doc
  with `memberIds`).
- **Why ids are `9100` + TIPLOC:** NaPTAN's own rail ids, and outside the
  `910G…` ids the TfL sync owns (its replication replaces whole docs and
  would overwrite ours). Checked: 154 of 154 TfL `910G` codes share the suffix.
- **Layout:** indent 1, non-ASCII escaped as `\uXXXX`, no final newline. Keep
  it, or diffs show every line changed; `refreshRailStations.ts` writes it this
  way.
- **Kept in git** on purpose (`.gitignore` exception): nothing in the repo can
  regenerate the join.

## `notNationalRail.json`

NaPTAN stops that are not National Rail stations (heritage railways, closed
halts, a Tyne and Wear Metro stop, a hovercraft terminal, bus links), each with
its reason. National Rail's live service still answers for many of their codes,
so it cannot decide this alone; they were chosen by hand on 2026-12-26.
`refreshRailStations.ts` never offers them again.

## Changing the list

Never edit by hand except to fix a known error. Use
`src/scripts/refreshRailStations.ts` (trial run first, additions named with
`--add`), then the four steps in `docs/national-rail/OPERATIONS.md`,
"Refreshing the station list": rebuild the Syncer's code list, seed Firestore,
deploy the Syncer, check search.
