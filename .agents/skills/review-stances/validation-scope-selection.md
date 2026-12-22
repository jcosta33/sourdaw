# Standing probes: validation scope, selection and failure reporting

Defects where a CI scope decision, test selector or failure reporter covers a different set of files or jobs than
the ones that actually run or fail: a decision needing only the API waits on a clone, a scheduled reporter cannot see a failing job, or
a workflow comment misstates where a check runs. Each probe names the input to plant, the comparison to make and the
check that must go red. Baseline for every probe: revert the admission change and run the named planner or
workflow-contract spec under `pnpm guard --profile focused -- pnpm test:run <spec>`; a green result means the spec
does not guard this boundary.

## Standing probes

1. **Node-only tooling exemptions classify the complete diff (#4484, #4932, #4933).** A diff that adds Node-only
   files without completing the opt-ins narrows coverage it should keep. Classify the actual diff, including root
   and nested specs, helpers and corpus inputs: known tooling keeps static and security checks on the narrow profile; mixed product,
   config and unknown paths keep the broad profile.

2. **An API-only scope decision needs no repository acquisition (#2700, #3119, #5818).** A checkout placed before
   changed-path filtering makes the scope decision wait on, and be cancellable during, a fetch it does not need.
   Enumerate every reusable-workflow caller with its event and effective permissions, and trace the pinned
   action's token, inline configuration, pagination and cleanup routes. Execute the actual filter entry and the
   inline resolver with mocked API pages and renamed files in an empty directory while denying subprocesses and
   network. Reintroducing checkout must fail "resolves PR scope without a repository checkout for every validation
   caller" in `scripts/__tests__/healthGatesWorkflow.spec.ts`; missing verdicts and failed or skipped selected jobs
   must still fail the aggregates.

3. **A scheduled reporter must see every report-producing job (#5001; #3119, #3170).** A job added after the
   reporter's `needs` list was written (`e2e-report` beside `e2e`) leaves a merge or upload failure outside both
   `failure()` and `toJSON(needs)`. Trace every report-producing job in `.github/workflows/nightly.yml` to the
   reporter's direct `needs`, its job-level condition and the serialized payload. Give the actual reporter
   command a payload whose only failed entry is `e2e-report`, run it with issue creation stubbed, and require the
   body to name it; separately prove the condition admits the scheduled run and excludes other events. Removing
   `e2e-report` from the direct `needs` must fail "reports a sole nightly E2E report failure on scheduled runs" in
   `scripts/__tests__/healthGatesWorkflow.spec.ts`, while the scheduled-only condition and the deploy job's own
   dependency policy stay intact.

4. **A workflow comment about where a check runs must match every workflow (#3170, #4854).** A comment that
   describes CodeQL as scope-selected in Health gates contradicts the retired pull-request CodeQL job:
   Nightly's security-extended analysis is the only CodeQL producer, so pull-request findings are detected
   after merge. Compare each such comment with the active triggers, job conditions and required `Gate`
   dependencies in every workflow that supplies the check; a comment describing one workflow must not imply
   the check runs in another.

5. **CI's declared worker limit must reach the isolated child (#3170, #3119, #5274).** The unit workflows
   declared four workers despite the repository's two-worker policy, and the isolated launcher separately
   imposed four in its clean child environment. Trace both workflow callers through `runIsolatedUnitShard.ts`
   to `vite.config.ts`, including shell inline fixture environments in `scripts/test-health-gate-scripts.sh`;
   assert both workflows and the actual spawned shard environment use at most two, while sequential guard specs
   use one and the four-way matrix remains intact. Raising either workflow or the launcher to four must fail
   `scripts/__tests__/healthGatesWorkflow.spec.ts` or `scripts/__tests__/runIsolatedUnitShard.spec.ts`, respectively;
   stale shell fixtures must fail the health-gate script harness.

6. **An advanced event base does not make main-only source a feature edit (#5240, #6745).**
   PR #5240 introduced the native transport selector comparing the event base directly with the feature head;
   a newer main-only transport/Cargo change then made an older tooling feature request mutation proof and fail
   its candidate-to-integration warm-graph check (#6740). The existing immutable-ref fixture verified fetched
   history using empty commits, leaving this scope-selection failure mode unprobed. In a disposable branched
   Git fixture, change owning source and the native graph only on main and tooling only on the feature, then
   invoke the real hosted producer. Require its `not-scheduled` summary and `restored=true` output. Compare the
   feature head with its unique merge base after binding the immutable event refs; a genuine feature source edit
   must still require proof and retain warm-graph checks, and absent refs or a missing/ambiguous merge base must
   fail closed. Restoring endpoint base-to-head comparison must fail
   `verifyNativeTransportMutations.spec.ts` "does not schedule main-only transport and graph changes for an older
   tooling feature".

7. **A moved validation step stops observing the files it names (PR #6610).** The plugin lint pass was
   handed shell globs through `spawnSync`, linted one file and reported success in under a second for
   months; PR #6610's review lacked a stance asking whether a relocated step still observes its targets.
   Probe: plant a known violation in a file the step claims to cover and confirm its CI run goes red, and
   compare its reported file count and duration with a directory run. In full mode the pass must receive
   directories, never globs, and must fail when it lints fewer files than the tracked, non-ignored sources
   under its targets, or when a target contributes none: restoring the glob targets must fail
   `scripts/__tests__/runLint.spec.ts` "hands a full run directories, because a shell-less spawn leaves
   globs unexpanded" and "lists the tracked files of the same directories it hands the plugin pass".

## Retired lessons

- Tooling paths missing from the planner profile or validation path filter (#4854, #4902, #4484, #4932, #4933) →
  enforced by `scripts/__tests__/prValidationScope.spec.ts` "keeps known review tooling security checked in the
  tooling profile" and "admits exact review helper source and matching spec %s".
