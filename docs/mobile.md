# Phone support (Phase 1: web)

EdgeSync on a phone is the PWA (`docs/pwa.md`) with a phone layout and two phone-specific features. A native Android
wrapper (Capacitor) is a separate, later step and is **not** built; iOS cannot be built from Windows at all, so iPhone
users would use the PWA from Safari.

## Phone layout

Measured in Edge's device emulation (touch on, 375x812 and 320 px wide), all three themes:

- No horizontal page overflow at 375 or 320 px.
- Every button, input, select and text area is at least 44 px tall (before: card actions were about 20 px, card titles 36 px).
- Inputs are 16 px (iOS Safari zooms the page when a smaller input gets focus).
- Card actions are always visible on touch screens (there is no hover on a phone).
- The three columns are swipeable lanes that snap, with the next lane peeking in; the header is compact; safe-area insets
  are applied (`viewport-fit=cover`).
- Drag and drop does not work with touch, so the arrow buttons on each card are how a phone moves a task.

`src/mobile.test.ts` pins these CSS rules so a later change cannot silently undo them.

## Share to EdgeSync

The manifest declares a `share_target` (GET `/share-target?title=&text=&url=`). On Android, once the PWA is installed,
EdgeSync appears in the system share sheet. A shared item becomes a **pending share**: the URL is reset to `/`, a banner
shows the text, and **nothing is written until you tap "Add to To Do"** (any web page can link to that URL, so it must
never write by itself). Long text is cut to the 200-character task-title limit and the banner says so. In a read-only
workspace there is no Add button. If you are on the workspace list, a hint says the share is waiting for a workspace.

Verified: unit and component tests, plus the real URL opened in an emulated phone in Edge (banner shown, one task added
to To Do, a reload did not add it twice). **Not verified: the actual Android share sheet**, which needs an installed
PWA on a real device over HTTPS.

## Merge summary ("what merged while you were away")

After a reconnect EdgeSync says what happened, in plain words: what others changed (added, moved, renamed, removed,
notes edited), how many offline changes of yours were sent, and anything **changed on both sides**, with what actually
won. Example from a real two-browser run (below): "Renamed on both sides. Everyone now sees “Layout B2”; the other name
was overwritten."

How it works (`src/crdt/mergeDigest.ts`): it watches Yjs events and classifies each change by transaction origin
(from the network, from this device, or loaded from this device's storage). A window is open while sync is not
`synced`, plus a 3-second settling period after it (the other device may reconnect a moment later; without this, whichever
device reconnects first would never see the other's edits). Edits you make while settling are live edits, not offline
ones. One summary is shown at the end; it is not a change feed, so live edits long after reconnecting are not reported.

What it will not tell you:
- A task **you** removed that someone else edited: Yjs emits no event for edits to an already-deleted task, so this
  cannot be seen. The reverse (someone removed a task you edited) is reported.
- Someone typing within the 3-second settling period looks the same as a late merge, so it is included.
- On a device that had nothing before (first open), the workspace simply loading is not reported as a merge.
- The summary lives in memory: reloading the page clears it.

Verified: 27 tests (two real Yjs replicas, fake sync status, fake timers), plus **two real browsers** (a phone-sized Edge
and a desktop Edge) against a real relay that was stopped while both made conflicting edits and then restarted. The
summaries matched what each side did: counts, the rename clash, the notes clash, and a task one side deleted while the
other edited it, and both boards converged. That run found a real ordering bug in the first design (the side that
reconnected first saw nothing), which the settling period fixes.

## Mutation checks

Hand-made breakages of the merge window and share-target rules were each caught by a test, except two overlapping
safeguards that protect each other (removing either alone changes nothing; removing both together is caught).

## Not covered

- A real Android or iOS device (layout feel, keyboard behaviour, the share sheet, installation).
- A persistent relay (the run used an in-memory relay that lost its state on restart, which is also why both sides saw
  late arrivals).
- More than two devices, and very large offline edit sets.
