# Lesson library: test observation scope

A test is invalid when it observes project truth or output in one place only, or when the boundary its claim depends on
is replaced by a controlled one.
Each probe answers the baseline question from the Review section of root `AGENTS.md` (what must break for this
check to fail, and does it observe what its name claims?) and carries its baseline mechanical probe unrestated:
revert the behavioral hunk or apply one targeted mutation, run the named spec, and a remaining green fails the
round. Run mutations only on a committed head through [reviewer isolation](README.md#reviewer-isolation).
Report a probe that cannot run with its exact mutation, named check and limitation, never as passed.

## Standing probes

1. **Project truth is observed in one place only.**
   Probe: assert raw CRDT, owner projections, both history stacks and the history tree together, and again
   after save, binary reload and session-mirror hydration. The identity census across reload and replay is
   `project-integrity.md` probe 6; saved inverses holding bad captures are `project-integrity.md` probe 3;
   exact-inverse inputs are in `moving-coordinate-inverses.md`. For rejected partial merges, pair this with the
   real-store probe in `command-entry-and-state-oracles.md` probe 1. Removing the producer, reload fence or
   copy must fail the case. A no-op request is observed through raw heads and both history stacks, never its
   returned value (`command-entry-and-state-oracles.md` probe 11).
   (#4036, #5578, #5064, #5157, #4564, #5926)

2. **Final equality hides a write followed by restoration.**
   Probe: count writes from a sentinel placed before the action and observe settled transitions, since
   notifications can miss a root install; keep identical-content replacement and an aborted private preview
   as clean controls, and compare any reported verdict with the final state it describes.
   (#5649, #5274)

3. **A flag, setter or presence stands for what the musician consumes.**
   Probe: observe PCM against an independent input, decoded bytes, painted pixels and console output during
   load, never a flag, setter, DOM presence, returned length or metadata.
   Preset audition must inspect the PCM of a successful live buffer start, excluding offline sources,
   and distinguish real catalog instrument envelopes/spectra and an effects tail under identical excitation.
   Restoring the common oscillator route must fail buffer admission; substituting one common PCM buffer
   across presets must fail musical discrimination. Admit project/history preservation only after the
   inspection bridge observes a genuine UI edit in the same app singleton; an empty bridge must fail.
   A placeholder that asserts its common tone rather than the sound it claims to audition is the blind form.
   Verify recorded PCM at the capture frontier before comparing it across reopen. Zero a known nonzero
   terminal interval at the producer-to-publication boundary while preserving its length. Require the independent
   terminal-content assertion to fail. The edited mixed-punch case (#6317) used an envelope matcher that cropped
   the final two blocks (#5888). Its published review covered MIDI tails and PCM read failures.
   Proof's active benchmark controls were silently ignored (#974, retained by #1084; related #832).
   Non-silence and a small default gain reduction could not prove the requested load. Observe the
   actual recipe's stereo PCM and public limiter telemetry on real WASM: +6 dB input into a -1 dB
   ceiling must remain over 1 dB reducing at warm and late checks. Reverting its canonical setter
   hunk must fail `crates/daw-dsp/benches/wasm/__tests__/deviceRecipes.spec.ts`. Historical review
   draws were unavailable; no model or stance attribution is established.
   The native Crumbs reopen (#4306) retained the right sample, saved mode and moving waveform cursor, and
   still audibly played the fixture two octaves down. An output level can pass in both modes. Use a
   deterministic source whose expected pitch differs under the default and restored modes. Record the
   original native device, recovered file bytes, held spectrum and released floor.
   (#187, #5013, #4904, #5812)

4. **Fixtures or history bytes the real producer would never write.**
   Probe: replay history from bytes the untouched historical producer wrote, read by the current reader. Check
   fixture values real publication normalizes (600 BPM published as 120) after hydration.
   (#2169, #5578)

5. **A process boundary is modelled by a buffered read or a closed pipe.**
   Probe: exercise real child pipes and process groups: a buffered parent read is not a Writable `false`, closed
   pipes are not group absence, only `ESRCH` proves absence, and every PID is validated before signalling. After
   the first `ESRCH` the owned group is retired: send zero signals to it or to a raw descendant PID, even when
   the identifier is reused, and make direct-PID-only termination fail a stalled case whose grandchild ignores
   TERM and closes inherited stderr; numeric PID validation alone is insufficient. Inspection `EPERM` stays
   provisional until `ESRCH`; EIO then `ESRCH` must still refuse mutation proof; persistent EIO retains the
   mutated source and partial evidence without restoration; persistent `EPERM` exhausts the deadline with its
   typed diagnostic.
   (#5624, #5240, #5115, #5320, #5331)

6. **A test double or controlled system cannot fail the way the real boundary does.**
   Review capture #2591 (`5cfdc662e38e`) tested 4 MiB ASCII through a real child, but that did not
   cover combined review-output capacity or raw-byte identity. Historical reviewer tier and prompt
   are unknown. Pair small real-pipe limit enforcement with caller-specific capacity checks, and
   compare a real non-UTF-8 Git diff with the installed bundle and live publication bytes. Replacing
   raw capture with UTF-8 round-tripping or comparing only decoded strings must fail
   `scripts/__tests__/prepareReview.spec.ts`; an actual large-diff acceptance compares independent
   streaming byte counts and hashes under the same cwd and environment without printing source.
   A local-model window guard fed a handbuilt prompt stays green while production prompt assembly grows
   (#5934, #6360): compose the request through production assembly, as
   `src/modules/AiRuntime/useCases/llmOrchestration/__tests__/localPlanningWindow.integration.spec.ts` does, and
   require appending text to the `buildPlanningSystemPrompt` result to fail it.
   Probe: exercise the real thing: the default launcher and owner fence, a real Git DAG, the installed tool, the
   SDK in its server environment, the live GraphQL schema, the pinned scanner, the served entry under the
   production CSP, the compiled build rather than the dev loader, and a transport buffer at production size. A
   custom dispatcher can bypass a global request mock. Where a double stays, type each mock from the exported
   callable and return its complete current result, so a stale owner result cannot pose as tested recovery. Fake
   a host receiver-sensitively, so an unbound method call throws. Derive fixtures from the producer's definition
   (live schema, upload-name template, the query the adapter emits), never from the consumer's regex or a
   hand-written response. Replace call spies and mocked authority with the real owner, and keep real state apart
   from any read projection that could hide it. Mutate what the double hid (drop `this`, change the result
   shape, add a segment, write outside the barrel, omit a still-present remote record from reads) and require
   the case to fail. Beside a valid commit, inject each extra write through the real store (a duplicate barrel
   action, an unrelated entity, a wrong value on an authorized field); with a real controller, fail the actual
   storage write once and repeat the cancellation. Read logged errors even when every assertion passes.
   A fake message port must consume replies in posted order: a refusal (`sampleBankError`) fences
   nothing about chunks queued behind it, so feed the double the first refusal, the still-queued stale
   chunks, then the `retiredBankReleased` reply; manually emitting that release before the stale chunks,
   or acknowledging rejected chunks, cannot prove the fence. Restore early credit release on the
   refusal in a committed private probe: the maintained ordered-port case must fail when a second port
   uploads before the release, while its healthy eight-chunk successor still respects the four-credit
   limit. Pair the shared-owner progress oracle with a real processor zone table larger than the credit
   window, and require a delivered owner zone acknowledgement to keep every staged follower pending
   beyond ten seconds (#5239).
   A capacity fix proven at a layer above the one that drops is the same defect: #4255 sized the native slot's
   note scratch to the engine's 128-event block and pinned it with a runtime double in the slot, while both
   format wrappers still cut their plugin-facing event lists at 64, so a full block lost its tail, note-offs
   included, below every assertion. Capture at the list the plugin reads (the CLAP `size`/`get` pair, the VST3
   `inputEvents` list) through the real wrapper, and require cutting that list back to the old bound to fail the
   case; a capacity restated across a crate edge needs a compile-time equality assert where both are visible
   (#6586).
   (#5639, #4271, #5615, #5705, #5595, #5363, #5284, #2097, #4496, #1949, #4577, #5649, #474, #2597, #2811, #2035, #5239)

    For a module-graph checker, compare its edges with actual installed Vite transforms and ESM execution
    under the checked project transform policy. All-inline named type imports and re-exports are erased;
    mixed value/type imports, explicit empty imports and re-exports, and bare side-effect imports retain
    evaluation. Give each runtime control a unique module identity and assert its target sentinel, then
    require erased-edge cases to stay out of the graph and every retained-edge case to expose a downstream
    missing key. Reverting the classification or dropping every empty-name edge must fail these planted
    cases. (#1572)

    A module-initialization guard must distinguish lazy function bodies from executed initializers (#6307, #6367).
    A whole-file constructor regex rejects a lazy `new Set()` in the real inspection reader; substituting one for
    the AST classification must fail the positive entry case. Classify AST initializers after normalizing erased assertions,
    `satisfies`, non-null and generic-instantiation wrappers. Accept identifier aliases only to imported runtime
    bindings, implemented local functions or prior validated bindings. Type-only imports and `declare function`
    declarations emit no binding: read an ambient getter with the emitted JavaScript and require that control to
    fail admission. Keep actual top-level calls/constructors, wrapped work, dynamic imports and wrong aliases as
    negative controls; passing a handwritten text fixture alone does not prove the served entry's runtime boundary.

7. **A configuration value, snapshot or count stands for runtime behavior.**
   Probe: a configuration value, successful scan, snapshot, literal checkout depth or request count proves no
   runtime behavior, object availability, upload or comparison coverage: paginate every main analysis
   configuration, drive checkout depth through a real fetch topology, and prove a reload by a changed
   `performance.timeOrigin`. Confirm the run checked the integration that lands.
   For keyboard controls, assert owned effects and that unowned keys during playback cause no state change or
   default prevention. Follow surviving Tab and focus moves needs a browser case: read the affected end-to-end
   job that runs it on the head, since a component case cannot show it.
   (#5243, #3548, #3170)

8. **The evidence claims more than its scope.**
   Probe: state the evidence scope: controlled engines prove the call path, not audible, hardware or
   cross-platform execution; a later pass does not explain an earlier failure; a comment about a third-party
   component is not evidence, so quote its primary source; a job that cannot run on the PR has its first hosted
   run as its only evidence.
   (#5595, #3170)

9. **The visible outcome is asserted while the value the caller reads is wrong.**
   A case drives a path to its run phase, committed work or chat text, while the function the caller
   awaits returns a status or leaves state that disagrees (a resumed undo that landed, reported
   `rejected` with the decision unselected and its claim released). The reply and the phase prove the
   path ran, not what the caller was told.
   Probe: call the function the caller calls, assert its returned value and the state it settles
   (selection, claim, receipts), then revert the line that produces that value; the case must fail.
   (#6548, #5611)

## Relocated

- A test awaiting away the disputed input interval of overlapping duplicate presses (#6218) →
  `command-entry-and-state-oracles.md` probe 8.
