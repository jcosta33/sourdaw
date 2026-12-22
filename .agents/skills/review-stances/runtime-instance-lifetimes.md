# Standing probes: strip, device, engine and settlement lifetimes

Defects where a strip, device, engine graph, preview source, credential session or settled task is replaced, reset,
disposed or cancelled while a continuation, callback or cached reference still acts for the outgoing instance, and
where a lifecycle control reads its label and its action from different states or cancels to a fixed state instead
of the one the cancelled operation replaced. See also `session-lifecycle.md`. Each probe names the failure mode, the input or state to drive and the check that must go
red, and names the mutation that must fail it where one is established. Controlled ports (media, graph, scheduler,
wall-clock) prove ordering, ownership and cleanup; they never establish physical hardware audibility.

## Standing probes

1. **Unmount is a Connect gesture (#3226).** `configurationPending` disables Connect, but `AiSection` unmounts when
   Preferences leaves AI (`section === 'ai' ? <AiSection /> : null`), which drops the flag, so a second Connect
   starts while the first probe is alive and the first then overwrites the second. A pending flag on a
   conditionally mounted surface is not a lifecycle lock. For any change that puts a network or IPC wait between
   opening a credential session and `replace_runtime`, walk Connect, leave the section and return, Connect again
   before the first wait settles, and name which runtime is installed; the first one is the finding.
   Check conditional DOM ownership too. In the automation sidebar, `fc30a188ee` introduced the
   ResizeObserver and `589815413b` split its target between conditional nodes. The introducing PR and review
   stance are unknown. Mount with no selected track, select one, close the sidebar and reopen it. Deliver distinct
   resize widths to each mounted lane viewport. Its row must use the new width and the outgoing observer must
   disconnect. Restore the effect's stable ref dependency and the remount case in
   `src/modules/TimelineEditor/presentations/views/__tests__/AutomationBottomPanel.spec.tsx` must fail.
2. **Cold strip: live eligibility is not an initialized strip (#2035, #2083, #5387, #5805).** Scheduler synth and
   drum devices are excluded from the Web Audio chain projection, so a MIDI track carries valid project instruments
   with no Web Audio node beside a node-backed effect, and MIDI import publishes the track with its default Synth
   after boot's strip projection. A device edit that requires an exact live before-chain then commits project truth
   for a lawful Remove Synth before first Play and fails against an absent strip; Play/Stop warming masks it. Drive
   the real import, Command/CRDT/history and engine boundary with a completed import, an actually absent strip and
   no Play gesture, and a cold plus an already initialized strip holding a MIDI synth or drum and an effect: real
   add, Undo and Redo keep project and native snapshots at the complete instrument and effect identities while Web
   Audio initializes or reconciles only node-backed members; an instrument-only edit preserves full native truth;
   Undo changes the existing live chain instead of sending an initialization snapshot only a matching strip
   accepts. Cover cold add/remove/reorder and grouped final-chain composition, and warm output, reorder and mixed
   full-chain replacement through the real graph writers with correct retained-id removal announcements. Controls
   that must still refuse: unknown device types, an existing mismatched strip, stale or unrelated project
   divergence, duplicate ownership; inject initialization rejection and require committed failure with no later
   parameter writes. Removing the projection or the missing-strip admission must fail the cold Command regression.
   In `tests/e2e/instrumentPanels.spec.ts`, the UI case requires the Remove Synth control unconditionally and
   clicks it before first Play.
3. **Settlement needs the current attempt, root and incarnation.** A continuation admitted by track ID, device ID or
   reused project timestamp alone can publish into a successor. Hold the continuation and replace what it belongs to:
    - Failed Freeze settlement (#2597): the failure settlement after the render refuses must still belong to the exact
      project root, revision, task and freeze aggregate when admitted and immediately before commit, and an old
      attempt must not clear a newer task in its finalizer. Hold settlement admission and, separately, its staged-write
      commit boundary; cancel, start a newer task, replace the root with the same timestamp and track ID,
      remove/recreate the track, or replace its take: the successor survives with no failed-Freeze history. Pair each
      refusal with a genuinely current retry that persists its reason and later freezes, undoes and redoes normally.
      Drive the real Command/durable-state route, never a direct use-case callback.
    - Crumbs waveform work (#5041, #5780): hold telemetry and peaks through the app-injected owner reader; replace an
      identical-ID root, and remove/restore the same device object while its preceding view is still present. Observe
      every committed owner transition before coalescing reconciliation so absence/type/owner/duplicate ABA cannot
      revive an old token. Do not start a newer load or replace the sample leaf before the refusal assertion (those
      guards hide a missing fence). Real ordinary parameter writes and fresh successor loads stay controls. Removing
      the synchronous owner refresh must fail the unchanged ABA case. This proves display authority only.
    - Elastic transient detection: change sensitivity on varied-pulse audio, await the actual detection and owner
      projection, and require count, drawing and marker hit-testing to update without a pointer refresh; switch clips
      and check the current clip's projection, retained lock, an unrelated clip and PCM. A subscription rollback must
      fail the real-store case (no Worker or performance claim); a fixture that explicitly opens every sensitivity
      target hides a target mismatch. Hold the real debounce across selection A, B, A, explicit editor close and
      reopen, source replacement and same-ID root replacement: the old gesture leaves native rows and PCM exact,
      settles its callers and releases listeners; only a fresh gesture may act on the new owner; an unrelated
      selection must not override an explicitly opened target. Removing pending-owner invalidation must fail real
      raw-state controls, not a cancellation flag. The same owner must survive a committed command's awaited
      presentation phase: #5843's direct editor completion fenced only clip IDs and request counters, while its
      analysis owner was already disposed. Hold a real post-commit host receiver after durable history and session
      Undo exist; source A/B/A, root replacement with identical values, provider replacement, editor reopen,
      unmount and successor Detect/sensitivity must retire only the outgoing presentation. Ordinary Undo keeps
      historical success feedback; no late completion may reapply truth or mark a replacement detected. Reverting
      the direct caller's source/root or revision fence must fail the registered editor integration cases.
    - Retained project after failed preparation (#293, caught during #6420): in
      `fermenterPatchAuditionUndo.integration.spec.tsx` case “admits fresh whole-patch edits after a public load fails
      before replacing the retained project”, call public `loadProject` with an explicit transaction whose preparation
      rejects. The original CRDT root stays; the pre-load patch token and any edit captured while preparation is held
      remain invalid, while a newly captured discrete preset edit and a continuous frame commit to raw truth,
      projection, panel, runtime and history/Undo/Redo. `runProjectLoadTransaction.spec.ts` cases “never revives an
      edit captured during a held successor after that successor fails” (including a premature `activate()` returning
      false) and “settles only the newest failed preparation while an older revoked preparation remains held” pin
      the two capture orders. Replacing fresh-edit
      admission with the retired load-ticket check must fail the fresh write; dropping captured admission or its
      monotonic revocation must fail old/held-token refusal. Also withdraw a successfully prepared public New or
      Recent replacement before activation while keeping the original root: `fermenterPatchAuditionUndo.integration.spec.tsx`
      case “admits a fresh preset after a public New project is withdrawn during successful preparation” must commit
      a new preset and Undo/Redo while the pre-switch token stays retired. `runProjectLoadTransaction.spec.ts` cases
      “settles a prepared withdrawn successor without reviving captured edits or its ticket” and “keeps edit admission
      closed until an abandoned held preparation settles” pin the owner terminal, including a late rejection. The
      real `replaceProjectData.spec.ts` case “settles a real prepared replacement withdrawn before activation” guards
      the Recent helper route. A merely prepared but withdrawn ticket must never strand its pending owner; a held
      abandonment must keep fresh edits denied until its I/O continuation settles, and a late older owner must not
      clear a newer pending owner. On a rejected preparation, the still-latest ticket retains only its transient
      cleanup right: `fermenterPatchAuditionUndo.integration.spec.tsx` case “restores an opened project after public
      New preparation rejects and admits a fresh preset” and `replaceProjectData.spec.ts` case “restores retained
      loading flags after a real replacement preparation rejects” require the old project to regain
      `initialized: true, loading: false`; actual activation and old edit captures still refuse. These checks do not
      establish audible output. The shared capture helper was
      introduced by main PR #293 (`6c63c7a65d8869975ceebbfe79bbaee199d4f120`); its old-capture fence remains
      necessary. Historical private reviewer models and stances are unestablished.
    - Fermenter audition session across equal-value successors (PR #6506, caught before merge): a completed,
      unedited preset leaves the local echo equal to the next project's patch, so value equality can return before
      retiring A/B slots. In `fermenterPatchAuditionUndo.integration.spec.tsx`, “retires an unedited preset audition
      across an equal-value successor project with reused IDs” and “retires an unedited preset audition across an
      equal-value same-ID device replacement” must disable both old slots after actual raw owner replacement. Keep
      the edited and continuous local controls: ordinary patch writes preserve A/B and Modified. Compare project
      identity plus raw track/device incarnation before exempting a local echo, and subscribe to owner publications
      so an equal projected value cannot suppress the observation. These in-memory cases do not prove browser or
      audible behavior.
4. **Shutdown reclamation needs a release inside the poll pass (#2976, #5064).** A whole-cascade wall-clock
   assertion names no cascade step and fails on a loaded runner after every stop and destroy assertion passed. Pin
   the scheduler-release transition itself in `crates/sourdaw-native/src/shutdown.rs`: keep an extra runtime owner
   through the first retirement sweep, release it inside the first `SCHEDULER_RELEASE_POLL` callback, and require
   the next sweep to destroy it before another wait. Independently hold the owner across a synthetic wait longer
   than `SCHEDULER_RELEASE_BUDGET` and require a retained, named abandonment with no second poll.
5. **Init fault announces a healthy engine (Levain, #946, #5227, #5587).** A buffered pre-init replay that escapes
   init's outer catch, or a failed engine creation that still posts `ready` on a later init while retaining its
   terminal fault, reports a healthy engine. Drive the raw port through a failed init, another init, a bank start
   and a release: the original error each time, no engine creation, replay or healthy ready, no rendered block. A
   fresh processor's successful init and bank-local replay still work. Dispose the same processor twice: two
   replies and a completed paced drain. Refusing a second init must not alter the shipped node's first-init
   readiness or the owner/follower bank lifecycle. Remove the terminal init refusal and the repeated-dispose answer
   separately; each unchanged named regression must fail.
6. **Unsupported NAM replacement preserves the sounding model (#5209).** An admitted stacked-wide LSTM shape whose
   deeper input width contradicts its render buffer is unsupported. Activate Capture mode and advance two identical
   loaded engines with identical input; attempt the unsupported replacement on one only; its subsequent PCM must
   equal the continuing reference with no reset, and be nonzero and separated from a matched unloaded/dry control
   (`has_loaded_neural_model` plus finite output passes while Circuit mode bypasses the capture). Pair empty-engine
   refusal with both supported topology boundaries and keep the selected library entry at the real import UI.
   Proves the shared DSP route, not native transport or physical playback.
7. **Cached preview sources outlive their engine graph (#187).** A preview source stopped only by the UI, with no
   disconnect or engine-lifetime cleanup, survives an engine reset. Start a cached preview through its real
   AudioEngine owner, then reset or dispose the engine: the source stops and disconnects before the outgoing graph
   retires, one completion notification, no admission against the outgoing lifetime. Start a successor during an
   old callback and deliver the old completion and release afterward; the successor survives. Pair nested reset,
   cleanup failure and disposed-engine refusal with ordinary previews that still coexist. Removing reset
   invalidation or the disposed-owner guard must fail those cases. Intent currentness permits preparation only;
   native monitoring readiness, programme isolation and audible A/B need their own evidence.
8. **Cold frozen export restoration finishes before rendering (#187).** A restoration set limited to clips omits
   active frozen prints. Input: a fresh runtime whose active frozen print is durable but absent from memory, beside
   an ordinary clip. Hold restoration: no render or encode; release it through the real cache owner: active frozen
   PCM appears in both mixdown and stems. Removing only its requested ID must fail before encoding. Preserve
   stale-print exclusion, the empty-clip fallback, cancellation and the dialog session fence (a late older callback
   must not paint a reopened dialog).
9. **VCA membership reaches committed runtime gain (#1049, #5789).** Inspector calls that bypass the committed gain
   continuation leave runtime gain stale. Drive Create, Assign and None through the mounted gesture, real Command,
   handler and reconciler. At the engine caller raw CRDT and projection agree and composed static or automated gain
   at the selected beat is observed through the gesture, Undo and Redo. Seed a non-unity group and an automated
   peer; check the scheduled value, no duplicate subject scheduling, unrelated tracks preserved. Reverting the
   matching component dispatch must fail its history and gain case. A gesture queued for a root snapshot must not
   reach a same-ID successor root, while an ordinary snapshot on the same project still lets it through; hold and
   release the real queue around production root replacement and inspect successor state, history and engine calls.
10. **Live cancellation is not durable cancellation (#1949).** An already-terminal cancellation retry that trusts
    live state after local persistence failed skips the durable write. Inject a real `Storage.setItem` failure
    during cancellation; the live run is terminal while the saved run is unchanged; cancel the same confirmation
    again. The retry must persist that exact run before releasing temporary run assets or confirmation resources,
    and must not report success while cleanup is pending. Repeat without temporary assets: an already-terminal no-op
    cannot prove persistence. A mocked cancellation helper misses the live-store-before-storage seam.
11. **A lifecycle control's label and action read different states (#5912).** A freeze item labelled
    `Update Freeze` from `freezeState.status === 'stale'` whose action branches on `track.frozen` dispatches
    `unfreezeTrack` for a stale track (which keeps `frozen: true`) and discards the take the user asked to refresh;
    a refresh also keeps `frozen: true` while rendering, so a label chosen from `frozen` offers Unfreeze mid-render
    and the unstopped render re-freezes the track. A spec asserting only the label, or asserting the current action,
    encodes the defect. List every reachable pair of the coarse flag and the lifecycle status, including transient
    states an operation writes before it settles (`freezing` with either flag, `error` with either flag); for each
    pair assert the label and the dispatched action in every control that offers them (track menu and Inspector are
    separate routes), deriving each expected action from what the label promises. Narrow each routing branch to a
    single status (for example `frozen && !stale` to `status === 'frozen'`): some per-state case must fail.
12. **A cancel restores the state the cancelled operation replaced (#5912).** Cancelling a refresh that writes
    status `unfrozen` while leaving `frozen` and the old buffer in place strands the track: Unfreeze returns early
    on that status. Cancel an operation that replaced a settled state at each await it crosses and assert the full
    prior state returns: flag, status and every field the status carries. Cancel the first run from an initial
    state and assert the flag as well as the status (catches a restore that sets the flag unconditionally); cancel
    during the last await while the awaited call still resolves and prove through the registered action pipeline
    that the aborted transaction restores the prior state (a unit test with a mocked repository cannot show the
    rollback).
13. **Reentrant writes during pending device promotion (#5769).** Iterating `pendingLoad.parameterWrites` once
    while the placeholder still owns the slot drops any immediate write that coalesces into an already-visited
    index during synchronous replay, clears nothing if replay disposes or removes the strip mid-loop, and leaves
    post-swap `onDeviceLoaded` writes marked pending because `pendingLoad.resolved` is still false. Drain
    descriptor `parameterReceipts` once before replay/bypass so reentered unapplied writes on a descriptor-owned
    placeholder cannot stamp applied truth, then drain `parameterWrites` before `bypassed` in a bounded pass loop
    that snapshots each batch with `splice(0)`, discards remaining spliced writes on mid-batch throw, and checks
    currentness before every replay step and before swapping the placeholder. Narrow `updateParam`, `updateBypass`,
    `updatePatch`, and `applyGrinderPreset` to `dn === pendingLoad.placeholder`, and guard rollback invalidation
    with `expectedPendingLoad` (skipping duplicate removal/teardown when a published node was already removed).
    Test generic placeholder reentry (same-param, scheduled, different-param, and bypass), post-swap
    `onDeviceLoaded` writes (scalar, patch, and preset), mid-replay `dispose()` / `removeDevice()`, mid-batch
    throw discarding trailing preset promises, same-ID replacement survival across rollback, descriptor-owned
    reentry leaving applied sequences unchanged, and unbounded self-reentry rolling back to the placeholder with
    `failed` state and `finalDn` destroyed.
