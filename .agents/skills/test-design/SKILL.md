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

A green test is evidence only when it would have gone red had the subject broken. This skill covers what a test asserts, what it waits on, what it doubles, and how its run is read. File placement, import paths, and mock-seam mechanics belong to [testing-file-layout](../testing-file-layout/SKILL.md).

## Core rules

### 1. A test must fail when its subject breaks

Name the mutation that turns the case red: revert the behavioural hunk or apply one targeted change,
then push so PR CI runs the named spec. A case that stays green under that mutation observes nothing.

**Why:** a pass alone does not establish that the test observes its claim.

### 2. Assert the observable the claim names

Assert the output value, the emitted event, the written document state or the rendered text, and not an intermediate the subject could skip. A call on a double is the observable only when the claim is that call across the subject's boundary (an engine node's `connect`, an injected `eventBus.emit`); then prefer asserting its arguments over its mere occurrence. A scheduled parameter call's time argument follows rule 8, not the raw `currentTime`. Assert ownership and non-effects (a stale completion must not revive retired state) when they are part of the claim.

**Why:** a bare call-count assertion stays green when the subject is rewired to a different route that produces the wrong result.

### 3. Await observable completion

Wait on a resolved promise, an emitted event, a store state, `vi.waitFor`, `expect.poll` or Playwright locator auto-wait. Never a fixed sleep, `page.waitForTimeout`, or a counted number of microtask flushes. Control the completion explicitly in the test.

**Why:** a fixed delay passes on a fast machine and races on a loaded runner, and a flush count encodes an implementation detail.

### 4. No conditional admission

A UI case never wraps its body in `if (await locator.isVisible().catch(() => false))`. A missing entry point fails the case. The probe is to remove or rename the entry point and confirm the case goes red.

**Why:** a case whose whole body sits in the branch reaches its end without an assertion when the control is absent.

### 5. Fixtures must discriminate

Choose inputs that a plausible wrong implementation fails. Use unsorted distinct values for an order statistic, unequal frame counts for an accumulation, and competing rows for a carry or tolerance rule. Include the cases that must stay rejected when loosening a validator.

For code-level tests, draw fixtures from the module's shared dummy factory in `src/modules/<Module>/__tests__/` where one exists, not from a shipped device, preset, project or other feature data unless that feature is the subject. Listening-test scenarios are exempt: they use their sole template fixture.

**Why:** sorted, equal or lone inputs let the wrong algorithm return the same answer; a product fixture drawn from a shipped feature couples the case to content the subject does not own.

### 6. Double at the subject's boundary, never inside it

Replace hardware, OS I/O, hosted services, the desktop bridge and an injectable's injected dependencies. Which seam replaces them — `spy` and `injectDependencies` for an injectable, `vi.mock` for a module outside the inject map, the two sanctioned contract-barrel mock shapes — is `testing-file-layout` rule 5. Keep the real collaborators the asserted behaviour depends on: action routing, Automerge authority, history, store projection, real event and `AppError` values. A mocked `AudioContext` proves requested parameters, not rendered sound or latency.

**Why:** a double of the thing under test asserts the double.

### 7. Reproduce a defect with a red test before the fix

For a behavior change or bug fix, write or update the focused test before changing production code.
State the intended failing assertion and the hosted job that is expected to execute it. PR CI's
affected-unit job observes only specs selected by `scripts/prAffectedUnitContract.ts`; script specs
outside that affected-unit population are generally covered by scheduled Nightly or another
explicitly selected hosted job. Do not claim that PR CI observed a fail or pass unless the relevant
hosted run actually selected and executed the spec. Cite the observed run, assertion result and any
selection or coverage limits; if no qualifying hosted run exists yet, say so.

Correct invalid tests and surface any defects they expose. Never change production solely to satisfy a bad test. Rule 1 probes the case's failure sensitivity during review.

### 8. Timing specs assert frames, not wall-clock time

For transport, scheduling and automation, assert frame or sample positions and pin the boundary: the loop seam, the block edge, the frame a suspended context resumes on. Schedule against an exactly encoded frame, never the raw `currentTime` quotient.

**Why:** wall-clock time varies by machine; the sample on which a change takes effect is the contract.

### 9. Run through the CI wrapper

Maintained E2E lives in `tests/e2e/`, asserts user-visible outcomes, and runs with one Playwright worker (`playwright.config.ts`). Execution:

PR CI runs unit probes through `pnpm test:run` and the bounded affected-unit job, and Nightly runs
the complete unit suite and end-to-end shards. Every maintained configuration uses the wrapper,
never bare Vitest run.

**Why:** `scripts/runVitestZeroTestGuard.ts` fails a run that collected no case or executed no assertion; bare Vitest exits zero.

**Enforced by:** `pnpm test:run` and `playwright.config.ts`.

### 10. A check can pass without observing

Read what the CI run executed, not its exit code. A `cargo test <filter>` that matches nothing exits
0, so check the `running N tests` line in the job log. Never grep linter output to decide pass or
fail; use the exit code. Under `set -o pipefail`, `grep -q` can fail a healthy producer on SIGPIPE;
capture first, then match. Read the tool's own summary (`Test Files`, `Tests`, `test result:`) in
the job log.

**Why:** each of these reports green while observing nothing.

**Enforced by:** `scripts/runVitestZeroTestGuard.ts` (Vitest only; does not catch zero-test `cargo test` filters, shell pipelines, or grepped linter output).

### 11. Prefix-dependent inverses need real grouped replay

When one batch member snapshots state produced by an earlier member, inspect the real history entry and replay the group (undo and redo) against both raw CRDT authority and its store projection.

**Why:** a correct forward final state cannot prove the inverse was composed from the batch prefix.

### 12. Performance gates bound product work, not runner speed

A main-thread task the product can split, defer or move off-thread keeps an absolute ceiling, such as no task of 50 ms or more. A single third-party operation the product cannot split is bounded against the same operation measured in the same page and run: a robust figure over several standalone samples plus a stated margin for the work that has to share its task. Never gate on a bare wall-clock figure that only a slower runner reaches.

**Why:** a ceiling that an irreducible operation reaches only on a slower runner fails without any product change, and teaches people to retry. A relative bound still fails when the product adds work to that task.

### 13. Emit bounded failure diagnostics before a stalled successor cancels the run

A test reporter or diagnostic harness must write bounded failure details (error message and location) as each case finishes rather than buffering them until end-of-run. Its regression test must hold a later case open, confirm the successor has started and the runner is still alive, and assert the earlier failure is already visible in output.

**Why:** buffering diagnostics until the final report hides the original failure whenever a later case hangs or a job deadline cancels the run.

### 14. Compose whole-case deadlines from sequential child timeouts and reject child errors

When a test spawns sequential child processes with per-child timeouts, enumerate every child call and compute the outer case deadline from the sum of those child timeouts plus fixture and cleanup headroom — never a smaller arbitrary wall-clock constant. Verify the composed deadline also fits inside the job timeout. Assert each child returned no spawn or timeout error (`result.error === undefined`) before checking exit status or output; lowering the child timeout to `1` ms must fail that assertion rather than pass or fail only downstream. Raising a parent deadline never excuses swallowing a child error.

**Why:** an outer deadline shorter than the sum of valid child timeouts aborts slow-but-healthy runs without naming the child cause, while checking only exit status or stdout can mask spawn and timeout errors.
