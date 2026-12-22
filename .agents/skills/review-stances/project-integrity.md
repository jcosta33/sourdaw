# Lesson library: project integrity

Defects where saved, replayed, imported or recovered project truth disagrees with what the musician committed: Save
certifying data that is not durable, admission accepting what hydration discards, saved history rows whose captured
relations no longer bind after reload, identity namespaces colliding across reload, imports losing source material,
recovery replacing a running project, a saved value missing from the first visible control, a cold reopen bypassing
the project's own original, and runtime delivery admitting stored material the project does not declare. Project
truth is the CRDT root; stores, engine state and session history are its projections or witnesses. Drive production
actions and real Automerge bytes (save, binary reload, fresh projections, hydrated history) and read raw CRDT truth
beside every projection; a probe that mocks the owner, starts at epoch 0 or stays in memory observes none of these
boundaries.

Related defect classes: replay against foreign or replaced truth in
`replay-authority.md`; Command entry, state oracles and regeneration footprints in
`command-entry-and-state-oracles.md`; runtime-monitor companions in `session-lifecycle.md` and
`input-monitoring-ownership.md`.

## Standing probes

1. **Save certifies the exact snapshot and every asset it references (#964, #1077, #2822, #3877).** Failure: Save
   returns true and clears dirty while the document points at PCM or state that is not durable, was edited after
   capture, or is certified by a receipt belonging to an older candidate.
   #6958's approval described testing late plugin edits on Save and read-status consumers, then claimed the same
   outcomes for Export. Export handled failed reads but skipped the edit counter (#7032). Probe both entry points
   with a successful capture and an edit reported while capture or the final write is pending. Save stays dirty.
   A written Export warns about the earlier state. Removing Export's counter comparison must fail
   `exportProjectFile.spec.ts`, while an unchanged nonzero count still permits success.
   For assets, abort only the referenced asset's durable transaction with other stores healthy. Save, clear
   runtime, and restore through the production read path.
   Save returns false and stays dirty, and one later Save persists the exact failed source. Queue a real owning edit
   right after a synchronous snapshot build (no extra await), and between persistence awaits while its Automerge
   write waits for an animation frame; Save fails or includes it, and every continuation flushes pending writes
   before reading identity, revision or receipts. Replace the same asset ID while settlement is held, and keep a
   decoded buffer across a metadata-only project load after a failed write of PCM B: no old receipt, witness or
   completion certifies the replacement, and cold reopen yields B. Restoring the old success path fails the
   import/Save/clear/restore case; collector protection also covers finalized recovery storage. The serializer's
   revision travels with its data and the build is rejected if it changes across a serializer await; repeat the
   retained-buffer case with a held success.
2. **Cold-cache consumers rebuild every durable reference and report owner results (#187, #4496).** Failure:
   export, mixdown, stems or recovery use a warm cache or a mocked owner, miss a buffer or swallow a failure.
   Probe: cold project with an ordinary clip and an active frozen print whose PCM has its own ID; both IDs reach
   cache restoration before encoding and the encoded PCM is inspected. Dropping the frozen ID fails before
   encoding; stale prints stay excluded and the empty-clip all-buffer fallback stays. Owner mocks satisfy the live
   callable result contract (a void strip mock threw inside recovery, was caught, and the spec stayed green); read
   logged recovery failures before trusting a pass (`test-observation-scope.md` probe 6).
   For derived renders, cold-reopen each project's own committed reference after another owner or an Undo branch
   has rendered competing PCM. Compare the restored sound as well as the stored ID. The separating transitions and
   mutation are in `asset-cache-publication.md` probe 7.
3. **Admission accepts only what hydration keeps (#4987, #5064, #3354, #1425, #515).** Failure: a project file or
   saved history entry passes admission, then the owning hydrator or restore owner discards or mis-writes it,
   taking selected takes, comp regions or nested satellites with it. Probe the serialized candidate before any
   project, raw or store replacement, then real owner hydration, on every route (top-level and saved-arrangement
   take lanes): reject anchor-only, depth-only, negative or nonfinite placement, malformed offset, a missing
   required capture; keep JSON-roundtripped legacy takes. For saved clip inverses seed real gain/warp envelopes and
   two automation lanes, corrupt one nested field of the persisted capture (string `gainDb`, point value,
   unsupported, malformed or non-name curve, negative beat, empty id, zero, negative, fractional or non-integer
   stair steps, duplicate note identities, malformed CC or pitch-bend rows, nonfinite number, one side of a
   mirrored optional satellite absent while present-empty stays distinct), hydrate fresh handlers and run real
   Undo: the entry is dropped before any write, raw, projections and history unchanged. Corrupt the inverse and the
   redo leg separately (also the paired point shapes of a move; swap a clip identity, placement or split snapshot;
   change a Delete Time plan's scope or make its replay legs disagree: a neutral generated schema can be narrower
   than the time-operation snapshot). A durable-head change alone must not refresh a removal inverse (#5064); add
   Redo after unrelated same-track growth (#1425 slot), a cross-track move's source order after a peer removal
   (#515) and split Redo with a recreated target identity. Partial move captures (`id`, `trackId`, `points`) use
   Automation's point contract, not the full-lane one. Revert the admission hunk and the rejection cases fail;
   array-only, sanitizer-only or mocked minimal-row assertions cannot show the restore owner admits what
   Arrangement already wrote. Keep valid null, present-empty and legacy-alias controls, and keep restore
   validation with the owner: admitting a forward action to the session mirror must not add it to executable
   action discovery.
4. **Saved replay binds relationships between individually valid rows (#5064, #3328, #4108, #4519).** Failure: each
   captured row passes its own shape check but its owner, identity or operation is foreign, so replay writes into
   an unrelated clip, track, lane or action. Probe: from a genuine saved entry change one relation only: a
   satellite or nested envelope `clipId`, one automation lane's `clipId` or `trackId`, sibling lane IDs made equal
   or equal to a resident unrelated lane, a retired lane id pointed at another track's lane, a split's
   right-fragment automation or satellite owner, the inverse or redo operation type (a valid `setTrackGain` inside
   `setDeviceParameter`, with and without optional metadata), or one side of a mirrored pair. Save/reload and
   hydrate fresh handlers: the whole entry or group is rejected before any write. Keep rich fractional, empty,
   historical and same-operation controls; enforce it in the owner, not by type equality.
5. **Guards and repairs are probed on the real persisted shape (#4111, #2169, #860, #645, #4292, #5495, #5578).**
   Failure: a guard refuses unchanged truth (key order, absent vs empty optional, new reference, UI-only state), a
   repair crashes on attached Automerge values, or captured coordinates are valid live but not replayable. Probe:
   run the real prepare, write, fresh projection, Undo, Redo route; reorder nested keys and pass absent,
   `undefined`, empty and populated optionals through the owning codec: unchanged JSON restores while changed
   values, array order, placement and malformed fingerprints refuse before a write. Reset projections as a fresh
   load does and give Undo a different selection and ghosts: durable truth round-trips, UI state survives. Flush
   CRDT settlement (equal values, new reference) before Undo of a retained publication handle. Create real
   concurrent conflicts at an attached `tracks` map and list, run the registered repair, save/reload bytes, then
   edit. For coordinate captures hydrate both history directions (`moving-coordinate-inverses.md` probes 4 and 5)
   and inject a pre-commit storage failure: document, projections, both captures, history, tree and mirror
   unchanged. A retained handle refuses once clip geometry changed.
   For grouped device writes, raw admission, the planned prefix and the executed midpoint are different states.
   #1857 (`064fb88392`, historical review stance unknown) projected an unclamped value while its real writer
   clamped it. Require shared scalar law and precise leaf absence through mixed patch/parameter group Undo/Redo,
   including restoration before a patch and terminal owner removal. Authenticate raw incarnation/presence again
   before mutation and the prospective owned intent; an early projected guard alone cannot protect publication.
   In `fermenterPatchAuditionUndo.integration.spec.tsx`, “keeps the mounted owner when a current-format partial track
   arrives” must append an unrelated raw track with an omitted `devices` field, then commit a fresh actual preset,
   Undo and Redo. Raw omission stays exact through forward commit; replay may materialize canonical defaults, so
   every supplied raw field, row incarnation and the pre-action projected sibling must stay unchanged through
   both history directions. An absent device chain is empty for this ownership scan; a present malformed chain or
   ambiguous owner still refuses raw write admission. “keeps a mounted Fermenter and its
   owner through malformed raw neighbors” must retain the mounted valid owner when null tracks, nonarray chains or
   null devices arrive in a real CRDT root. The safe read is not evidence that malformed truth admits a write; keep
   duplicate and wrong-type refusal and raw project/track/device incarnation checks (#6506, caught before merge).
   For missing-source relink (#4013; provenance in `command-entry-and-state-oracles.md` probe 6), create real
   history for active clips and inactive alternatives, then change one captured source or owner through an
   authoritative write. Actual Undo and Redo must refuse atomically, preserving raw CRDT, projections and the
   retained history unit; an unrelated gain edit must survive a permitted source replay. Probe the
   publication fence with a peer source write after handler staging: raw truth and its projection must agree on
   refusal. If a nested projection rebase drops the staged source intent, refuse without history or a commit claim
   and release the uncommitted replacement; preserving peer gain does not imply unconditional concurrent admission.
   Inspect the existing action/inverse buffer-retention reader on both history sides so Undo cannot abandon PCM needed by
   Redo. A label-only history view, callback spy or store-only fixture does not establish those contracts. Add real
   save/binary-reopen and audible observations before claiming durability or playback beyond the raw document.
6. **Identity namespaces are declared, scoped by path, and fail closed across reload and replay (#5157, #4036,
   #1857, #5570).** Failure: the ID walk marks a valid project repair-required (blocking Save, Undo), copied
   subtrees collide, or a replayed entry remints IDs. Probe: load each shipped demo and template, save, reload:
   repair gate stays clear. Produce entries through real Command, save and load the Automerge document, reset every
   projection and hydrate the session mirror, then require a full global census, exact values and real Undo/Redo
   replayed twice: a split before surviving identified automation points (points before, at and after the cut;
   dyadic and non-dyadic cut; nested points and cross-domain owners), a rich audio split with clip-local gain-point
   IDs, and a chord track whose `migrationBase` copies live IDs. Retained copied IDs reserve the live namespace:
   preoccupy the preferred generated ID under an unrelated owner, and let a peer claim a captured ID after Undo:
   zero-write refusal, no reminting. Producer-local scopes stay local: canonical clip-local gain-point IDs repeat
   across clips and equal a track ID, while duplicates within one envelope, track/clip/device collisions,
   repeated arrangement IDs and an undeclared copying slot stay repair-required. Scopes (`INDEPENDENT_ID_SCOPES`)
   are keyed by path from the namespace root, never object identity, and each has a case inside a real
   `change(from(doc))`, where list reads return fresh proxies. For a batch-admitted restored clip that precedes a
   split, compare the IDs captured at preflight with the committed IDs before reload and replay twice: a live
   execution that remints a preflight capture is not replay-stable. Read executable entries from the full history
   owner, not its label-only view; draw is singleton-only, so a rejected draw/split batch proves admission only.
7. **An import must cross the serialized owner boundary (#3968).** Failure: parser, writer and mocked owner each
   pass, yet events vanish or land past the usable extent. Probe: real bytes through the real parser into owning
   stores and document, then Undo/Redo, with event-only inputs and points after notes or on an extent boundary;
   dropping an event or channel, skipping the owner write, mis-sizing the extent or skipping a history half each
   fail.
8. **A lossy import accounts for the whole source (DAWproject, #5656, #5795).** Failure: an import keeps playable
   siblings while silently dropping or misreporting source elements. Probe: enumerate the legal source grammar and
   account for every preserved, omitted or partially kept element, including named descendants under rejected
   owners and malformed, nonnumeric, nonfinite, empty and whitespace-only values against the actual parser
   fallback. Assert warning identity, owner, order and cardinality beside playable siblings; remove each
   accounting branch and its case must fail.
9. **Checkpoint catalogs need scoped metadata, atomic authority and active-project binding (#3945).** Failure:
   hydrating the catalog reads every stored root, publication is not atomic, or a handle surviving a create/load
   lifecycle overwrites the incoming project or moves its cursor. Probe: owner-filtered metadata-only reads,
   validating only a selected root; abort after queued successes publishes nothing; two connections race one
   expected revision. Every restoration route, ownerless and private bypass included, against active project
   identity, canonical document contents and catalog selection.
10. **Recovery and retry must preserve the running project, history and bound undo (#3338, #5595, #3356).**
    Run the same-tab recovery specs on the head under the guard (`pnpm guard --profile broad -- pnpm test:e2e <spec>`), read the latest nightly for them, and
    run the branch-switch and retry-budget cases under the focused guard. Failure: recovery navigates, replaces, or
    restores outgoing undo onto a different document truth. Probe: failed branch switch whose durable recovery
    selects a third branch: final active document and undo history agree (exact rollback is the positive control).
    Unavailable-entry recovery or initial App rejection on a same-tab saved project with future-side Undo: same
    identity, raw/projected owners, PCM digests, witness-bound history, successful Undo/Redo, new document
    (`performance.timeOrigin` changed). Corrupt retry-budget storage fails closed with one budget across host and
    child; a late entry error to a dirty running project navigates and consumes nothing.
11. **A saved parameter reaches the first visible control without optional engine registration (#5749; restore
    paths from #109 and #4169).** Run the page-reopen spec on the head under the guard (`pnpm guard --profile broad -- pnpm test:e2e <spec>`), read the latest nightly for it, and
    run the mounted-panel cases under the focused guard. Failure: a saved Proof scalar first
    appears at its default until optional engine registration hydrates the cache. Probe: save a non-default
    parameter, close the page, and reopen the explicitly saved snapshot in a fresh runtime before playback or
    editing; assert the exact value on the visible control. Separately seed the persisted row, clear the module
    cache and mount the actual panel without bridge registration; assert the same value; while mounted, reset the
    cache with the saved disclosure tier equal to the default tier and assert the saved value again before a
    gesture. Reverting only the panel restoration call must fail the cold-value case. Preserve validated read-only
    rehydration, initialized live state, stale-owner refusal and live meters, with no engine or project write;
    unconditional UI admission and a genuine saved snapshot prevent a vacuous pass. UI evidence does not establish
    audible behavior or engine acceptance.
    Bacteria Bitcrush Cascade serialized a 174-key parameter map above the generic 128-key
    limit from #2035 that strip rehydration applied in #2083. Save through the real project
    entry point and reopen that artifact cold. Require the target effect node to rebuild and
    compare rendered PCM with a preset-configured reference and a bypassed control. Raw keys
    and the first visible preset values only witness project and panel state.
    Full Fermenter patches include macro and mapping arrays (#6321; introducing source and unknown review
    provenance in `command-entry-and-state-oracles.md` probe 2). After real continuous macro/morph and scalar edits,
    compare the complete raw device chunk with fresh hydration, engine projection and declared history behavior;
    numeric mirrors and persister calls cannot prove those arrays survived. For saved-patch claims, save
    through the real owner, clear warm state and binary-reopen the actual saved snapshot before asserting the patch
    and first visible controls. Restore preset highlight and filtered Next from the actual patch/registry identity,
    without persisting an A/B UI session. Keep pending M → N → Undo M → Redo N and stale queued refusal coherent
    under current owner fences. Raw-CRDT and fresh-hydration evidence alone establishes neither saved binary reopen,
    browser behavior nor audible output; run the corresponding acceptance route before making that claim.
    Native Crumbs restore (#4306) loaded the saved WAV into a fresh instance but omitted the saved mode.
    The visible sampler and binary snapshot said Drum while its native voice used the Quick pitch mapping.
    In a cold binary reopen, use a non-default mode and compare its rendered pad pitch before and after
    reopening on the native carrier. Bypassing the mode write must fail
    `syncCrumbsNativeInstances.spec.ts`. The recorded #4306 acceptance covered graph attachment and
    playback presence. It left the saved mode's effect on the native output untested.

    A saved custom 909 hat with empty `engineParams` inherited the previous kit's named open articulation (#8204).
    Circuit-engine admission traces to `b2d0f61177e82dc5964753149386ff8207c8b103`, and #917 retained the missing
    write in the shared projection. Historical review draws are unknown. On each of pad indices 2 and 3 at 48 kHz,
    compare note 60 at velocity 100 on a fresh processor and on a processor that received the other kit on that
    pad. Check both switch directions and control for explicit `open=0`, `open=1` and release. Keep the saved
    omission through binary reopen. Check for one live and offline articulation write after the engine type,
    the matching value in the native patch, and an unchanged base pad after a one-hit sound lock.
    Removing the default write must fail the reused-pad PCM comparison in
    `toasterProcessorShipped909Hat.spec.ts`.
    Bacteria XY morph snapshots captured in the panel (#7031, introduced by #4222 / `120c9e2b41`) stayed in
    session-only `bacteriaStore` as "UI metadata" with no `deviceState` codec, persistence mirror, or project
    hydration, so every export/import or reload dropped all four corners while in-memory morphing still passed.
    Probe: capture distinct globals and active band params across A/B/C/D on a mounted `BacteriaPanel`, JSON
    round-trip through `buildProjectData` and `applyImportedProjectData`, mount a fresh `BacteriaPanel` beside an
    isolated sibling instance, verify all four capture chips stay populated, and drive XY interpolation to assert
    exact bilinear `updateDeviceParam`/`persistDeviceParam` writes; reverting snapshot persistence or hydration must
    fail `BacteriaPanel.snapshotPersistence.integration.spec.tsx`.

    - Saved Toaster A1 Kick step matrix and kit state stayed absent from the live `ToasterPanel` after
      `applyImportedProjectData` until `audioDevice.loaded` fired (#7028; introducing PR `#937` / `7b2c76215c`,
      historical private review draws unknown). `hydrateToasterKitFromProject` was only wired to
      `audioDevice.loaded`, while `applyImportedProjectData` calls `resetToasterForProject` and defers audio-graph
      creation until Play; existing tests called `registerToasterDevice` directly or stubbed
      `resetModuleStoresToDefault`. Probe: import a multi-instance snapshot with baked pad clips into a fresh state
      without `audioDevice.loaded`, mount the actual `ToasterPanel` before Play, and verify the saved step matrix,
      independent second-instance state, post-import step edit persistence, and re-export round-trip; reverting
      `ensureToasterDeviceFromProject` from `ToasterPanel` must fail the cold import-before-Play assertions in
      `ToasterPanel.projectImportHydration.integration.spec.tsx`.

12. **A cold reopen reopens the project's own original before any library or peer (#5778).** Failure: resolving a
    missing asset reads an authorized mapped library or asks a peer although the project already durably owns the
    verified original, so revoking the grant or ending the session takes the source with it. Probe: save a mapped
    original into project ownership, revoke the library grant, end the session, reopen cold and request its hash
    through the real caller; the exact verified project-owned bytes return and no `asset.request` leaves. A resident
    Blob or a still-authorized library file cannot stand in for the project's durable owner. Removing the
    owner-scoped lookup must fail that cold case; keep lease and journal cleanup, alias and PCM protection, and
    terminal retry fences.
13. **Stored keys do not establish descriptor membership (#807, #831).** Failure: playback delivery or
    Off/disabled/removed-lane restoration admits every stored automation key, so an unknown Bacteria key or bogus
    Yeast/Knead keys reach the runtime although their descriptors declare no such automatable parameter. Probe: for a
    known descriptor, require a declared automatable member AND the existing internal-key denial on both delivery and
    restoration. Drive a valid member beside an unknown stored key, an empty descriptor, and a driving receipt whose
    same-ID owner loses parameter admission: no invalid runtime write, and raw/project, semantic/session history and
    macro state unchanged. Carrier positives use admitted parameters (Bacteria `mix`), with an independent real Knead
    refusal; a declared-values-only fixture cannot expose the permissive fallback, and forcing a carried predicate on
    Crumbs (an ordinary Web route whose native fallback refuses) cannot prove a native body exists. Keep the unknown-family
    compatibility control and the hosted-plugin asymmetry (delivery requires its attached published parameter;
    restoration invents no separate manual base); narrowing the global parameter law would change unrelated
    consumers. Removing the membership conjunct must fail the unknown-key case.
14. **Linked automation material belongs to the resolved source.** Failure: the linked-lane getter resolves
    the source before checking the follower's local points, while Transport keeps an empty-points early return, so a
    follower with no points of its own delivers nothing (a valid source's `macro1 = 0.8` arrived, the follower's
    scaled `mix = 0.4` did not). Probe: carry an empty follower, without dummy points, through track playback and
    clip ownership using real admitted scaled source material; require its exact terminal runtime event on both
    routes and unchanged raw lanes, links, parameter bases, semantic/session history and active macro recording.
    Keep dangling, cyclic and nonlinked-empty refusals, Off/disabled/recording gates, and held-versus-source
    duplicate controls. A local empty array is not absent linked material; admitting a link must not revive an
    invalid source or suppress the wrong target. A getter value alone is not follower playback evidence; restoring
    the empty-points early return must fail both routes.
15. **Every undoable entry a new command records reaches the saved session history (#3328, #4953, #6497).**
    Failure: the session mirror refuses an entry whose inverse has no internal replay contract, and its walk stops
    there, so on reload that entry and every older one behind it are gone; in-memory Undo still works, so specs
    that never save and hydrate stay green. #3328 made the mirror refuse uncontracted inverses without registering
    the three section range removals, and #4953 shipped `automateParameterRange` on `removeAutomationLane` and
    `restoreAutomationLanePoints` without contracts. Probe: for a command that adds or reuses an inverse, record it
    behind an older unrelated entry, save, reload, reset projections and hydrate the mirror, then require both
    entries in order and exact state after each Undo and Redo; removing the new contract must fail the case.
    Reviewing a new command, list its inverse types and check each against `getInternalUndoSessionReplayContracts`.
16. **Undo's redo capture covers what that undo actually retires (#5282, #8719).** Failure: a recording entry
    freezes take membership at commit while Undo retires every current take naming the clip, so a same-clip take
    or comp edit that arrived after commit is missing on Redo unless the undo-time capture replaces the stale one.
    Probe: through the real recording commit, add a later same-clip peer take and a comp edit, then Undo → Redo
    and require the exact take identities and comp payload in raw Automerge truth and projection while one gesture
    entry remains. Repeat after session hydration so the paired inverse and redo payloads are independent, and keep
    a legacy inverse capture control. Remove the undo-time refresh or make Redo use only its commit-time capture;
    the case must fail.

## Retired lessons

- Chord migration base copies locked chorded projects (#1857) → enforced by
  `src/app/__tests__/captureCommandBatchPreflightState.spec.ts` ("admits a chord track whose migration base");
  scope rule stays in probe 6.

## Relocated

- Ordinary content publication is not root replacement for device automation ownership (#1648, #3847):
  `session-lifecycle.md` probe 9.
- Aborted graph repair restoring monitoring from the committed root (#5286): `input-monitoring-ownership.md`
  Retired lessons.
- A projected absence is not a committed deletion for input owners (#5283): `input-monitoring-ownership.md` probe 6.
- A declared Body choice never entered the worklet schema (#5254): `security-and-platform.md` Retired lessons; the
  producer-to-worklet admission rule is `correctness.md` probe 9.
