---
name: test-design
description: >-
    Design tests that observe their claimed subject and fail when it breaks.
    ALWAYS apply when deciding what a case asserts, choosing its fixtures, writing
    its waits, deciding where a test double's boundary sits, writing or changing a
    Vitest or Playwright case or a Rust test, verifying a bug fix or behavior
    change before editing production code, and reviewing whether a test
    observes what its name claims — even if the change looks like a one-line tweak
    to an existing spec. Skip file placement, naming, and mock-seam mechanics
    (testing-file-layout), driving the live UI ad hoc (playwright-ui-bridge), and
    production code with no test change.
---

## Purpose

A green test is evidence only when it would have gone red had the subject broken. This skill covers what a test asserts, what it waits on, what it doubles, and how its run is read. File placement, import paths, and mock-seam mechanics belong to [testing-file-layout](../testing-file-layout/SKILL.md). See the [testing guide](../../../docs/06-testing.md) for harness choice.

## Core rules

### 1. A test must fail when its subject breaks

Name the mutation that turns the case red: revert the behavioural hunk or apply one targeted change, then run the named spec. A case that stays green under that mutation observes nothing.

**Why:** a pass alone does not establish that the test observes its claim.

**Enforced by:** test design review and focused verification.

### 2. Assert the observable the claim names

Assert the output value, the emitted event, the written document state or the rendered text, and not an intermediate the subject could skip. A call on a double is the observable only when the claim is that call across the subject's boundary (an engine node's `connect` in `docs/06-testing.md` §6.3, an injected `eventBus.emit` in §5); then prefer asserting its arguments over its mere occurrence. A scheduled parameter call's time argument follows rule 8, not the raw `currentTime`. Assert ownership and non-effects (a stale completion must not revive retired state) when they are part of the claim.

**Why:** a bare call-count assertion stays green when the subject is rewired to a different route that produces the wrong result.

**Enforced by:** review only; `docs/06-testing.md` §1 "Observe the outcome".

### 3. Await observable completion

Wait on a resolved promise, an emitted event, a store state, `vi.waitFor`, `expect.poll` or Playwright locator auto-wait. Never a fixed sleep, `page.waitForTimeout`, or a counted number of microtask flushes. Control the completion explicitly in the test.

**Why:** a fixed delay passes on a fast machine and races on a loaded runner, and a flush count encodes an implementation detail.

**Enforced by:** review only; `docs/06-testing.md` §1 forbids fixed microtask counts.

### 4. No conditional admission

A UI case never wraps its body in `if (await locator.isVisible().catch(() => false))`. A missing entry point fails the case. The probe is to remove or rename the entry point and confirm the case goes red.

**Why:** a case whose whole body sits in the branch reaches its end without an assertion when the control is absent (#4441).

**Enforced by:** test design review; the `isVisible()` guard class is catalogued in `.agents/skills/review-stances/test-validity.md`.

### 5. Fixtures must discriminate

Choose inputs that a plausible wrong implementation fails. Use unsorted distinct values for an order statistic, unequal frame counts for an accumulation, and competing rows for a carry or tolerance rule. Include the cases that must stay rejected when loosening a validator.

For code-level tests, draw fixtures from the module's shared dummy factory in `src/modules/<Module>/__tests__/` where one exists, not from a shipped device, preset, project or other feature data unless that feature is the subject. Listening-test scenarios are exempt: they use their sole template fixture.

**Why:** sorted, equal or lone inputs let the wrong algorithm return the same answer; a product fixture drawn from a shipped feature couples the case to content the subject does not own.

**Enforced by:** review only; the mutation probe of rule 1 exposes a non-discriminating fixture.

### 6. Double at the subject's boundary, never inside it

Replace hardware, OS I/O, hosted services, the desktop bridge and an injectable's injected dependencies. Which seam replaces them — `spy` and `injectDependencies` for an injectable, `vi.mock` for a module outside the inject map, the two sanctioned contract-barrel mock shapes — is `testing-file-layout` rule 5. Keep the real collaborators the asserted behaviour depends on: action routing, Automerge authority, history, store projection, real event and `AppError` values. A mocked `AudioContext` proves requested parameters, not rendered sound or latency.

**Why:** a double of the thing under test asserts the double.

**Enforced by:** review only; boundary guidance in `docs/06-testing.md` §1, §2 and §5.

### 7. Reproduce a defect with a red test before the fix

For a behavior change or bug fix, write or update the focused test before changing production code. Run it and observe it fail on the intended assertion. Make the production change, rerun the same test, and observe it pass. Paste both outputs with the verification evidence.

Correct invalid tests and surface any defects they expose. Never change production solely to satisfy a bad test. Rule 1 probes the case's failure sensitivity during review.

**Enforced by:** review only.

### 8. Timing specs assert frames, not wall-clock time

For transport, scheduling and automation, assert frame or sample positions and pin the boundary: the loop seam, the block edge, the frame a suspended context resumes on. Schedule against an exactly encoded frame, never the raw `currentTime` quotient.

**Why:** wall-clock time varies by machine; the sample on which a change takes effect is the contract.

**Enforced by:** review only (probes 5 to 7: `.agents/skills/review-stances/audio-timing-format-laws.md`).

### 9. Run through the wrapper and the guard

Maintained E2E lives in `tests/e2e/`, asserts user-visible outcomes, and runs with one Playwright worker (`playwright.config.ts`). Commands:

```bash
pnpm guard --profile focused -- pnpm test:run <spec>
pnpm guard --profile broad -- pnpm test:e2e <spec>
```

Use `pnpm test:run` for every probe, never bare `vitest run`.

**Why:** `scripts/runVitestZeroTestGuard.ts` fails a run that collected no case or executed no assertion; bare Vitest exits zero.

**Enforced by:** `pnpm test:run`, `pnpm guard` and `playwright.config.ts`.

### 10. A check can pass without observing

Read what the run executed, not its exit code. A `cargo test <filter>` that matches nothing exits 0, so check the `running N tests` line. Never grep linter output to decide pass or fail; use the exit code. Under `set -o pipefail`, `grep -q` can fail a healthy producer on SIGPIPE; capture first, then match. `pnpm guard` prints no child output on success, so add `--show-output` and require the tool's own summary (`Test Files`, `Tests`, `test result:`).

**Why:** each of these reports green while observing nothing.

**Enforced by:** `scripts/runVitestZeroTestGuard.ts` for Vitest only; review only for cargo, shell and linter checks.

### 11. MIDI note-correlation regressions prove the rack boundary

When a MIDI transform or filter stores a Note On decision for a later Note Off, test supplied `noteInstanceId` values through `MidiRack`. Attack one equal-pitch note, change the deciding parameter while it remains held, then attack and release a second identity before the first. Assert the emitted identity and the transformed pitch or suppression, and make the fixture fail if instance correlation is replaced by channel/pitch FIFO. Keep identityless FIFO coverage separate.

**Why:** a FIFO fallback and true instance correlation agree on single notes; only overlapping equal-pitch holds tell them apart.

**Enforced by:** review only (probe 8: `review-stances/audio-timing-format-laws.md`).

### 12. Prefix-dependent inverses need real grouped replay

When one batch member snapshots state produced by an earlier member, inspect the real history entry and replay the group (undo and redo) against both raw CRDT authority and its store projection.

**Why:** a correct forward final state cannot prove the inverse was composed from the batch prefix.

**Enforced by:** review only (probe: `review-stances/replay-authority.md`).

### 13. Recording admission needs the real first-frame seam

For any recording-admission change, hold worker readiness through the real recorder-to-transport route and drive the first nonempty processor block at a known `AudioWorkletGlobalScope.currentFrame`. Prove that no successful-start observable or uncaptured transport interval exists before the actual sample-zero receipt, then prove exactly one start after it.

**Why:** a returned boolean, worker-ready message, main-thread callback time, or pre-resolved recorder mock cannot establish capture-clock alignment.

**Enforced by:** review only (probe 10: `review-stances/input-monitoring-ownership.md`); the nearest existing specs are `src/modules/AudioEngine/repositories/audioRecorder/__tests__/recordingCapturePlacement.integration.spec.ts` and `src/modules/AudioEngine/worklets/__tests__/recordingProcessor.spec.ts`.

### 14. Performance gates bound product work, not runner speed

A main-thread task the product can split, defer or move off-thread keeps an absolute ceiling, such as no task of 50 ms or more. A single third-party operation the product cannot split is bounded against the same operation measured in the same page and run: a robust figure over several standalone samples plus a stated margin for the work that has to share its task. Never gate on a bare wall-clock figure that only a slower runner reaches.

**Why:** a ceiling that an irreducible operation reaches only on a slower runner fails without any product change, and teaches people to retry. A relative bound still fails when the product adds work to that task.

**Enforced by:** review only; `docs/06-testing.md` §1.
