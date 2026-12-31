#!/usr/bin/env bash
#
# Loads Network Rail's new timetable into one environment, from your Mac
# (owner, 2026-12-31: "download the file, put it in a folder and done on
# staging, then the same on prod with minimal Firebase reads and writes").
#
#   ops/rail-timetable.sh staging                 # build from the newest file in the folder, then load staging
#   ops/rail-timetable.sh prod                    # load production with the data staging was loaded with
#
# Options:
#   --file <cif.json.gz>     use this file, not the newest in the folder
#   --yes                    do not ask before writing
#   --ignore-new-stations    load even though the timetable has possibly new stations
#
# The folder: RAIL_TIMETABLE_INBOX, by default the nr-timetable folder beside
# stationly-backend. Put the newest CIF_ALL_FULL_DAILY_toc-full.json.gz there
# (raildata.org.uk, "NWR Schedule", Data files).
#
# What it does, staging:
#   1. builds the data on this Mac (dist/scripts/buildRailTimetable.js): no
#      Firestore, no National Rail calls; it refuses a partial or broken file;
#   2. stops if the timetable has stations our list does not (it lists them
#      and what to do), unless --ignore-new-stations;
#   3. uploads the data file (about 4 MB, not the 140 MB timetable) to the
#      server (the dry run then compares the server's station list with the data's);
#   4. dry run on the server (reads the backend's copy in memory, no Firestore);
#   5. asks, then writes only the stations that changed, and waits until the
#      backend holds what was written (a second dry run finds nothing to write);
#   6. remembers which data file it loaded (data/rail-timetable/applied-staging.json).
# Production repeats 3 to 5 with that same file, so it gets exactly what
# staging was checked with. Nothing here reads staging's database to copy it.
#
# The servers: Env/<Staging|Prod>/ssh/connect.sh beside this repo (the ssh
# key and host are read from it). The backend lives in ~/stationly-backend on
# both, with the timetable scripts deployed (PR #214).
#
# Full steps and what each check means: docs/national-rail/OPERATIONS.md,
# "Station companies and destinations".
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
ENV_NAME="${1:-}"
shift || true
FILE=""; YES=0; IGNORE_NEW=0
while [ $# -gt 0 ]; do
    case "$1" in
        --file) [ -n "${2:-}" ] || { echo "--file needs a file: ops/rail-timetable.sh staging --file <cif.json.gz>" >&2; exit 2; }; FILE="$2"; shift 2 ;;
        --yes) YES=1; shift ;;
        --ignore-new-stations) IGNORE_NEW=1; shift ;;
        *) echo "unknown option: $1" >&2; exit 2 ;;
    esac
done
case "$ENV_NAME" in
    staging) ENV_DIR="Staging" ;;
    prod|production) ENV_NAME="prod"; ENV_DIR="Prod" ;;
    *) echo "usage: ops/rail-timetable.sh staging|prod [--file <cif.json.gz>] [--yes] [--ignore-new-stations]" >&2; exit 2 ;;
esac

say() { printf '\n▸ %s\n' "$*"; }
die() { printf '\n✗ %s\n' "$*" >&2; exit "${2:-1}"; }

OUT_DIR="$ROOT/data/rail-timetable"
mkdir -p "$OUT_DIR"
MARK_STAGING="$OUT_DIR/applied-staging.json"

# ── The server ────────────────────────────────────────────────────────────────
CONNECT="$ROOT/../Env/$ENV_DIR/ssh/connect.sh"
[ -f "$CONNECT" ] || die "no $CONNECT: it names the ssh key and host for $ENV_NAME"
KEY="$(sed -n 's/.*ssh -i \([^ ]*\) .*/\1/p' "$CONNECT" | head -1)"
HOST="$(sed -n 's/.*ssh -i [^ ]* \([^ @]*@[^ ]*\).*/\1/p' "$CONNECT" | head -1)"
KEY="${KEY/#\~/$HOME}"
[ -n "$KEY" ] && [ -n "$HOST" ] && [ -f "$KEY" ] || die "could not read the ssh key and host from $CONNECT"
# -n: never read this script's input (it would swallow the answer to "Type yes").
SSH=(ssh -n -i "$KEY" -o BatchMode=yes -o ConnectTimeout=20 "$HOST")
SCP=(scp -q -i "$KEY" -o BatchMode=yes -o ConnectTimeout=20)
remote() { "${SSH[@]}" "cd ~/stationly-backend && $*"; }

# ── Staging: build from the newest file ───────────────────────────────────────
if [ "$ENV_NAME" = "staging" ]; then
    INBOX="${RAIL_TIMETABLE_INBOX:-$ROOT/../nr-timetable}"
    if [ -z "$FILE" ]; then
        FILE="$(ls -t "$INBOX"/CIF_ALL_FULL_DAILY_toc-full*.json.gz 2>/dev/null | head -1 || true)"
        [ -n "$FILE" ] || die "no CIF_ALL_FULL_DAILY_toc-full*.json.gz in $INBOX: download it from raildata.org.uk (NWR Schedule, Data files)"
    fi
    [ -f "$FILE" ] || die "no file $FILE"
    say "Timetable file: $FILE ($(du -h "$FILE" | cut -f1), saved $(date -r "$FILE" '+%d %b %Y %H:%M'))"
    gzip -t "$FILE" 2>/dev/null || die "the file is not a whole .gz: download it again"

    say "Compiling the backend scripts"
    npx tsc -p . >/dev/null || die "the backend does not compile"

    say "Building the data (about a minute, no Firestore, no National Rail calls)"
    BUILT="$OUT_DIR/latest-build.json"
    rm -f "$BUILT"
    node --max-old-space-size=3000 dist/scripts/buildRailTimetable.js --file "$FILE" --out "$BUILT" || die "the build refused this file (see above): nothing loaded"
    DATA_NAME="$(node -e 'const d=require(process.argv[1]); console.log(`rail-timetable-${new Date(d.madeAt).toISOString().slice(0,10)}.json`)' "$BUILT")"
    # Kept as latest-build.json until it is loaded: a run that stops (new
    # stations, a "no") leaves the file staging was loaded with, and its
    # checksum in applied-staging.json, as they were (PR #214 review).
    DATA="$BUILT"

    NEW_COUNT="$(node -e 'const d=require(process.argv[1]); console.log((d.stationCheck?.newCodes??[]).length)' "$DATA")"
    if [ "$NEW_COUNT" != "0" ] && [ "$IGNORE_NEW" = "0" ]; then
        say "The timetable has $NEW_COUNT possibly new station(s) our list does not:"
        node -e 'const d=require(process.argv[1]); for (const c of d.stationCheck.newCodes) console.log(`    ${c.crs || "---"}  ${c.name}  (TIPLOC ${c.tiploc}, ${c.calls} calls)`)' "$DATA"
        cat <<'EOF'

  For each one, decide:
   - A real new National Rail station: add it to the station list
       1. download NaPTAN's rail stops (see src/scripts/refreshRailStations.ts) and run
          npx ts-node src/scripts/refreshRailStations.ts --naptan <file.xml> --add <CRS,...> --write
       2. npx ts-node src/scripts/makeRailCrsIndex.ts --out=../StationlySyncer/src/main/resources/nationalrail/rail-crs-index.json
       3. deploy the backend, run seedRailStations.ts --write on staging (and later production),
          and deploy the Syncer with the new index
   - Not a National Rail station (Metro, tram, Underground, heritage, abroad): add
       "9100<TIPLOC>": "<why>" to src/data/nationalRail/notNationalRail.json
  Then run this again. To load anyway and decide later: --ignore-new-stations
EOF
        exit 3
    fi
    NO_TRAINS="$(node -e 'const d=require(process.argv[1]); const n=d.stationCheck?.noTrains??[]; console.log(n.length + (n.length ? ": " + n.map(s => s.crs + " " + s.name).join(", ") : ""))' "$DATA")"
    say "Our stations with no trains in these dates (closed for works, seasonal or gone; reported only): $NO_TRAINS"
else
    # ── Production: the data staging was loaded with ────────────────────────
    [ -z "$FILE" ] || die "--file is for staging: production loads the data file staging was loaded with"
    [ -f "$MARK_STAGING" ] || die "nothing loaded on staging yet: run ops/rail-timetable.sh staging first"
    DATA_NAME="$(node -e 'console.log(require(process.argv[1]).file)' "$MARK_STAGING")"
    DATA="$OUT_DIR/$DATA_NAME"
    [ -f "$DATA" ] || die "the data file staging was loaded with ($DATA) is gone: run staging again"
    WANT="$(node -e 'console.log(require(process.argv[1]).sha256)' "$MARK_STAGING")"
    [ "$(shasum -a 256 "$DATA" | cut -d' ' -f1)" = "$WANT" ] || die "$DATA_NAME changed since staging was loaded: run staging again"
    say "Loading production with $DATA_NAME, as loaded on staging $(node -e 'console.log(new Date(require(process.argv[1]).at).toString().slice(0,21))' "$MARK_STAGING")"
    # A newer timetable file waiting in the folder means staging has not been loaded with it yet.
    INBOX="${RAIL_TIMETABLE_INBOX:-$ROOT/../nr-timetable}"
    NEWEST="$(ls -t "$INBOX"/CIF_ALL_FULL_DAILY_toc-full*.json.gz 2>/dev/null | head -1 || true)"
    SAVED="$(node -e 'console.log(Math.round((require(process.argv[1]).sourceSaved || 0) / 1000))' "$MARK_STAGING")"
    if [ -n "$NEWEST" ] && [ "$SAVED" != "0" ] && [ "$(stat -f %m "$NEWEST")" -gt "$SAVED" ]; then
        die "$(basename "$NEWEST") in $INBOX is newer than the file staging was loaded with: run ops/rail-timetable.sh staging first"
    fi
fi
UNTIL="$(node -e 'console.log(new Date(require(process.argv[1]).until).toISOString().slice(0,10))' "$DATA")"

# ── The server: its project, then the data file ───────────────────────────────
say "Checking the $ENV_NAME server ($HOST)"
remote 'test -f dist/scripts/applyRailTimetable.js' || die "the server's backend has no timetable scripts: deploy the backend first"
# The station lists are compared by the dry run ("stations: ... only on the server, ... only in the data"),
# and a different list is refused there: production's deploy leaves src/ out, so there is no file to compare.
# The project this server's key is for, read the way the write reads it (.env's FIREBASE_KEY_PATH included).
PROJECT="$(remote 'node dist/scripts/applyRailTimetable.js --which-project' | tail -1)" || die "could not read which project the $ENV_NAME server's key is for"
# A Firestore project id, nothing else (it goes into remote commands; an empty one would pass the staging check).
[[ "$PROJECT" =~ ^[a-z][a-z0-9-]{4,}$ ]] || die "unexpected project id '$PROJECT' from the $ENV_NAME server's key"
PROD_FLAG=""
if [ "$ENV_NAME" = "prod" ]; then
    [[ "$PROJECT" == *prod* ]] || die "the production server's key is for '$PROJECT', not production"
    PROD_FLAG="--prod"
else
    [[ "$PROJECT" != *prod* ]] || die "the staging server's key is for '$PROJECT', which looks like production"
fi
"${SSH[@]}" 'mkdir -p ~/stationly-backend/data/rail-timetable'
"${SCP[@]}" "$DATA" "$HOST:stationly-backend/data/rail-timetable/$DATA_NAME"
say "Uploaded $DATA_NAME (timetable until $UNTIL) to project $PROJECT"

# ── Dry run, ask, write, wait ─────────────────────────────────────────────────
dry() { remote "node dist/scripts/applyRailTimetable.js --data data/rail-timetable/$DATA_NAME"; }
say "Dry run on the server (reads the backend's copy in memory, no Firestore)"
DRY="$(dry)" || { echo "$DRY"; die "the dry run refused (see above): nothing written"; }
echo "$DRY"
WRITES="$(printf '%s\n' "$DRY" | sed -n 's/.*would write \([0-9]*\) records.*/\1/p' | tail -1)"
[ -n "$WRITES" ] || die "could not read the dry run's count"

if [ "$WRITES" != "0" ]; then
    if [ "$YES" = "0" ]; then
        printf '\nWrite %s records to %s (%s)? Type yes: ' "$WRITES" "$PROJECT" "$ENV_NAME"
        read -r ANSWER || ANSWER=""
        [ "$ANSWER" = "yes" ] || die "not written" 0
    fi
    say "Writing $WRITES records"
    remote "node dist/scripts/applyRailTimetable.js --data data/rail-timetable/$DATA_NAME --write --project $PROJECT $PROD_FLAG"
    # What was there before, kept on this Mac too: production's next deploy clears the server's data/ folder.
    BEFORE="$(remote "ls -t data/rail-timetable/before-$PROJECT-*.json 2>/dev/null | head -1" || true)"
    if [ -n "$BEFORE" ]; then
        "${SCP[@]}" "$HOST:stationly-backend/$BEFORE" "$OUT_DIR/" && say "What was there before is saved in $OUT_DIR/$(basename "$BEFORE") (a record; to undo, load the right timetable file again)"
    fi
    say "Waiting for the backend to hold what was written"
    for i in $(seq 1 20); do
        sleep 30
        LEFT="$(dry 2>/dev/null | sed -n 's/.*would write \([0-9]*\) records.*/\1/p' | tail -1 || true)"
        [ "$LEFT" = "0" ] && break
        if [ -n "$LEFT" ]; then echo "    $LEFT still to arrive"; else echo "    the dry run did not answer this time; trying again"; fi
    done
    [ "${LEFT:-}" = "0" ] || die "the backend does not hold it all yet after 10 minutes: run the dry run again later"
else
    say "Nothing to write: $ENV_NAME already holds this timetable"
fi

if [ "$ENV_NAME" = "staging" ]; then
    # Loaded: now it takes its dated name, and becomes what production gets.
    mv "$BUILT" "$OUT_DIR/$DATA_NAME"
    DATA="$OUT_DIR/$DATA_NAME"
    node -e 'const fs=require("fs"); fs.writeFileSync(process.argv[1], JSON.stringify({file: process.argv[2], sha256: process.argv[3], at: Date.now(), until: process.argv[4], source: process.argv[5], sourceSaved: Number(process.argv[6]) * 1000}, null, 1))' \
        "$MARK_STAGING" "$DATA_NAME" "$(shasum -a 256 "$DATA" | cut -d' ' -f1)" "$UNTIL" "$(basename "$FILE")" "$(stat -f %m "$FILE")"
    say "Staging holds the timetable until $UNTIL. Check the staging app (station settings, \"Where are you going?\"), then run: ops/rail-timetable.sh prod"
else
    say "Production holds the timetable until $UNTIL. The reminder email stops until three weeks before then."
fi
