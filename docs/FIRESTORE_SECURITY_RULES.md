# Firestore security rules

**Status (2026-11-30): TODO, not yet checked or applied.** The rules live only
in the Firebase console; they are not in any repo. Do the check below on
staging and prod, then tick it off here.

| Project | Current rules checked | Deny-all applied |
|---|---|---|
| Staging (`mindthetimefcm`) | not yet | not yet |
| Production | not yet | not yet |

## Why deny-all is the right rule

Every reader and writer of Firestore is a server using a service account:

- `stationly-backend` (`firebase-admin`)
- `StationlySyncer` (`firebase-admin` / `google-cloud-firestore`)

Server (Admin SDK) access **ignores security rules**. Rules only apply to apps
and browsers that connect to Firestore directly, and none do (checked
2026-11-30):

- iOS links only Firebase Auth (no `FirebaseFirestore` in the Xcode project).
- Android/KMP has no Firestore dependency.
- The website (`StationlyUI/web`) and the admin console (`stationly-admin`)
  talk to the backend over HTTP only.

So the safest rule, with nothing to break, is: deny all direct access. It
stops anyone who extracts the Firebase config from an app from reading or
writing the database (users and their emails, `support_payments`,
`support_receipts`, `web_donations`, everything else).

## How urgent it is

Check the current rules first (Firebase console, Firestore Database, Rules):

- `allow read, write: if false;`, or rules that check `request.auth`: fine
  for now; apply deny-all when convenient.
- `allow read, write: if true;` (or any rule that allows everyone): **urgent**.
  The whole database is readable by anyone with the app's Firebase config.
- `if request.time < timestamp.date(...)` ("test mode"): open until that date,
  denied after. If the date is in the past it is already locked; apply
  deny-all anyway so it is explicit.

## The rules

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    // All access goes through the backend and the Syncer (Admin SDK),
    // which these rules do not apply to. No app, website or browser
    // reads or writes Firestore directly.
    match /{document=**} {
      allow read, write: if false;
    }
  }
}
```

## Applying them (staging first, then prod)

1. Firebase console, the project, Firestore Database, **Rules**.
2. Note (or copy) what is there now.
3. Replace it with the rules above.
4. **Rules Playground**: a `get` of `/support_payments/anything`, unauthenticated
   and as a signed-in user, must say **Denied**.
5. **Publish** (live within about a minute).
6. Staging: sign in, boards load, live times update, a support purchase
   completes; backend logs show no new `PERMISSION_DENIED`.
7. Repeat on production.

**Undo**: the Rules tab keeps every published version; restore the previous
one.

## If a client ever needs Firestore directly

Add `allow` rules for exactly those paths (scoped with `request.auth`). Keep
the support collections (`support_payments`, `support_receipts`,
`support_meta`, `web_donations`) and `users` denied.

## Later (optional)

Keep the rules in this repo as `firestore.rules`, referenced from
`firebase.json` next to the indexes, and deploy them with
`firebase deploy --only firestore:rules --project <id>` instead of pasting.
