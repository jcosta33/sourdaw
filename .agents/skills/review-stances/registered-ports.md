# Standing probes: registered ports

Defects where a cross-module dependency reaches its consumer through a module-level slot that does not
have the registered-port shape of [ADR 0065](../../decisions/0065-cross-module-dependencies-are-registered-ports.md):
reading it unfilled skips work, answers a default, or returns null; its fill accepts null or undefined;
its registrar runs after a reader can run; or specs reach it in a way production never does. The
consequence is a wiring fault that drops a write or a projection with no report: wrong audio, or a
runtime that disagrees with committed project truth. Read the fixed commit's slot, its fill, every
reader, and the `src/app` registrar together; a hunk shows the slot, not who reads it first.

## Standing probes

1. **Every new module-level slot is classified (#7393).** Failure: a diff adds a module-level `let`
   outside tests that holds a collaborator from another module, and nobody decides whether it is a
   dependency slot, a lazy cache or runtime state. #7393 added `grinderFactoryPresetRuntimePort`
   (`let effect: Effect | undefined`) and shipped as an unclassified slot. Probe: list every
   module-level `let` the diff adds or retypes under `src/` outside tests; for each one a `src/app`
   registrar fills, it is a dependency slot and probes 2–5 apply.
2. **An unfilled read throws naming the registrar (#7393).** Failure: the reader uses optional
   chaining (`effect?.()`), a default collaborator, or a `null` return to mean "not registered", so
   a commit's runtime write is silently skipped. #7393's publish left the engine on the old patch
   under a committed preset whenever the slot was empty. Probe: read the port in a fresh module
   graph without its registrar and require an error naming the port, the caller when the reader
   takes one, and the `src/app` registrar. Restoring the silent skip must fail that spec. A port
   whose absence is a real product state says so in its read type, and every caller handles it.
3. **The fill takes a non-null value.** Failure: the fill's parameter admits `null` or `undefined`,
   so a spec or a teardown can unfill the port and production can store "nothing". Probe: read the
   fill's parameter type at the head; a nullable parameter, or any spec that fills with `null` or
   `undefined`, is a finding.
4. **The registrar runs before the first reader.** Failure: the registrar runs after a route that
   can read the port, so the first read throws in production, or a silent port skips it. Probe:
   name the earliest production reader (render, command handler, subscriber, commit callback) and
   require the `src/app` order to fill the port first; `src/app/__tests__/bootstrap.spec.ts` must
   pin that order, and moving the registrar after the reader's registration must fail it. A reader
   that runs only after a command commits needs its registrar before command handlers register.
5. **Specs fill through the production fill, and one observes the registrar's fill.** Failure: a
   spec reaches the port by `vi.mock` of its defining file or by writing the slot, so production's
   fill and the unfilled path stay unobserved; a spec unfills the port in teardown, which ADR 0065
   forbids; or no spec runs the real registrar, so deleting its fill line stays green. Probe: grep
   the diff's specs for the port. A case that exercises the filled path fills it through the same
   fill function production calls, in the case or its setup, and no spec clears it; the
   unfilled-read case of probe 2 is the one case that leaves it empty. One case must call the real
   `src/app` registrar and observe the port reaching its collaborator; deleting the registrar's fill
   line must fail it.
6. **Every nullable slot the diff adds is counted.** Failure: a later change adds a nullable
   dependency slot and no reviewer lists it. Probe: for `<sha>` the head and then the base, run
   `git grep -nE '^(export )?let [A-Za-z_$][A-Za-z0-9_$]*(:.*\| *(null|undefined)| = (null|undefined))' <sha> -- 'src/' ':!**/__tests__/**' ':!**/testing/**' ':!*.spec.*' ':!*.test.*' | sed -E 's/^[0-9a-f]{40}://; s/:[0-9]+:/: /' | sort`
   and diff the two outputs. Most rows are lazy caches and runtime state and appear in both; classify
   each row only the head has by probe 1's rule (a slot a `src/app` registrar fills is a dependency
   slot), and require each such slot to meet probes 2–5. The grep is a lower bound: it lists
   single-line nullable slots, function-typed ones included, but a slot holding a default
   collaborator, declared with `!`, or typed across lines produces no row, so probe 1's manual list
   is the only check for those.
