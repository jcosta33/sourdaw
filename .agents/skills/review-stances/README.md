# Domain verification guidance

This directory records defect classes and concrete checks. Consult the material relevant to the
change, and report what you exercised and any limitation. Retire a lesson only when a named test or
rule enforces it, and record that test or rule with the retired lesson. When a lesson moves, leave a
pointer to its new location.

## Index

This index is the contract for which file owns which failure mode; adding, merging or retiring a
file updates its line in the same change.

- [ai-request-authority.md](ai-request-authority.md): an AI-originated request reaches project state with authority or protections the user's text never granted.
- [asset-cache-publication.md](asset-cache-publication.md): decoded or durable audio publishes after its target, source or authority changed, or loses residency early.
- [async-file-imports.md](async-file-imports.md): an asynchronous import publishes without its request, project or budget authority, or skips autosave bookkeeping.
- [audio-source-time.md](audio-source-time.md): a reader, edit or saved history selects a different source frame than playback does.
- [audio-timing-format-laws.md](audio-timing-format-laws.md): tempo, parameter-frame, scheduled start or stop, MIDI or format output disagrees with an independent reference.
- [bundled-model-assets.md](bundled-model-assets.md): a packaged model misses emitted weights, loses output windows, or breaks cold worker loading.
- [closure-authority-proof.md](closure-authority-proof.md): a destructive closure acts on an unbound, moved, split or reinterpreted observation.
- [code-craft.md](code-craft.md): a forbidden construct lands with nothing red: baselined file, missing rule, unobserved rule, or widened baseline.
- [collaboration-teardown.md](collaboration-teardown.md): collaboration teardown, backup, handoff or receive-side sync acts on a runtime other than its own.
- [command-entry-and-state-oracles.md](command-entry-and-state-oracles.md): a mutation bypasses Command, half-applies, or overlapping inputs act on state read before an earlier commit.
- [correctness.md](correctness.md): a generic behavior or invariant break.
- [guard-reclamation-proof.md](guard-reclamation-proof.md): the guard deletes or retains storage, or settles processes, on partial, stale or denied OS observations.
- [input-monitoring-ownership.md](input-monitoring-ownership.md): capture and monitor owners outlive or lose committed intent, or unproving signals certify recording frames.
- [keyboard-action-accessibility.md](keyboard-action-accessibility.md): a row's main action is pointer-only, sibling actions trigger it, keyboard focus paints invisibly, or an editor's entry-focus effect steals the draft selection or caret.
- [maintained-e2e-specs.md](maintained-e2e-specs.md): a browser spec loses its locator or precondition, or runs against a foreign server, origin or build.
- [meter-reading-ownership.md](meter-reading-ownership.md): a destructive meter read lets one consumer drain, borrow or invent another's measurement.
- [moving-coordinate-inverses.md](moving-coordinate-inverses.md): an inverse, Redo, macro or reader recomputes coordinates against a basis the edit moved.
- [packaging-hook-lifecycle.md](packaging-hook-lifecycle.md): a packaging hook consumes files from a lifecycle stage or platform layout that the builder no longer supplies.
- [project-integrity.md](project-integrity.md): saved, imported, recovered or delivered project truth disagrees with what the musician committed.
- [provider-egress.md](provider-egress.md): provider requests or AI diagnostics leak credentials, misaccount usage, or cross the gateway after cancellation.
- [public-repair-records.md](public-repair-records.md): repair replies or record values are admitted with wrong identity, ordering, serialization, diagnostics or credential material.
- [registered-ports.md](registered-ports.md): a cross-module dependency slot skips, defaults or accepts null when unfilled, or is filled after its first reader.
- [release-provenance-drift.md](release-provenance-drift.md): a script, literal, name or merge edit leaves release digests or provenance records stale.
- [rendered-ui-layout.md](rendered-ui-layout.md): rendered layout, paint, contrast or repeated rows differ from what class, state or data implies.
- [replay-authority.md](replay-authority.md): Undo, Redo or a deferred continuation writes over truth other than the one it captured.
- [review-authorization.md](review-authorization.md): review evidence keeps authorizing delivery after its artifacts, live state or token permissions stop supporting it.
- [runtime-instance-lifetimes.md](runtime-instance-lifetimes.md): a continuation acts for a replaced instance, or a lifecycle control reads the wrong state.
- [security-and-platform.md](security-and-platform.md): native authority, renderer trust, installer, toolchain or secret-scan boundaries admit unowned or unverified inputs.
- [session-lifecycle.md](session-lifecycle.md): a transport, scheduler, pump or recording runtime acts for a lifetime the gesture or root no longer owns.
- [startup-entry-availability.md](startup-entry-availability.md): startup leaves a blank document, or recovery repeats effects across a running document.
- [test-observation-scope.md](test-observation-scope.md): a test observes truth in one place, or replaces the boundary its claim depends on.
- [test-timing-and-isolation.md](test-timing-and-isolation.md): a verdict depends on elapsed time, unobserved deadline work, leaked state, or one terminal observation.
- [test-validity.md](test-validity.md): a test passes without observing its subject: unadmitted entry, bypassed route, self-computed oracle, unfalsifiable pin.
- [trusted-script-delivery.md](trusted-script-delivery.md): a trusted script runs through a substitute path, validates an unmerged tree, or overwrites shared Git publication state.
- [validation-scope-selection.md](validation-scope-selection.md): a scope planner, collector or reporter covers different files or jobs than those that run or fail.

## Reviewer isolation

When verification requires a temporary mutation in an author lane, obtain an exclusive handoff of
the clean committed exact-head lane. Save original bytes, run the focused guarded check, wait for
its processes to exit, restore only the changed paths and verify bytes, branch, head and clean state
before handback. Report an unrun check as a limitation. Preserve unrelated files and work.
