# Lint engine ownership

For checks, `scripts/runLint.ts` runs the existing native `.oxlintrc.json` pass, the native core rules and public JavaScript
plugins in `.oxlint-plugins.json`, then the retained `eslint.config.mjs` pass and the
read-only quality pass in `.oxlint-quality.json`. The plugin
and final ESLint passes retain the previous ESLint targets and ignore set, with
`scripts/lint/sourdaw.mjs` explicitly added to their full targets. The final ESLint pass also
names `releasingTypeScriptParser.mjs` and `reportPeakHeap.mjs` from that directory. The native pass
excludes some JavaScript tooling and existing TypeScript debt that still needs these checks.
The native phase permits an unmatched selection so an intentionally ignored focused
target can reach those enforcing passes. The plugin phase still rejects an empty
selection, and ESLint still rejects missing target paths.

The plugin config spells out the effective preset settings, promotions, and scoped
exceptions. Preserve those settings when upgrading plugins; loading a package does not
load its ESLint preset. `sourdaw.mjs` owns the local AST rules and their filename policies.
Its type-query accessor accepts Oxc's `TSImportType.source` string literal as well as
the original TypeScript parser's `argument` representation; neither route resolves
dynamic expressions.

Oxlint reserves native plugin names. Public plugin rules therefore use
`react-hooks-js/`, `promise-js/`, `jsx-a11y-x-js/`, and `import-x-js/` in configurations and inline disable
comments. The remaining plugin names stay unchanged. ESLint registers these names
without enabling moved rules in check mode, so the split passes accept each other's suppressions.
It also retains the historical `react-hooks/`, `promise/`, `jsx-a11y-x/`, and `import-x/` plugin
registrations so directives naming inactive rules remain valid. Those registrations
enable only the three bulk-owned hook rules (`exhaustive-deps`, `refs`, and
`set-state-in-effect`) under their original `react-hooks/` names. The other moved
hook rules use `react-hooks-js/`. Unknown rule names still fail directive validation.
Unused-disable reporting remains off because neither pass observes all rules.

ESLint also owns the promoted React rules `exhaustive-deps`,
`naming-convention-context-name`, `naming-convention-ref-name`, `no-array-index-key`,
`set-state-in-effect`, and `use-state`, plus the three bulk-owned hook rules above.
Their existing per-file violation budgets stay in `eslint-suppressions.json`.
The runner names that file with `--suppressions-location` for both checks and fixes;
extra violations fail, and unused counts fail until explicitly pruned. This includes
`no-void` and `no-restricted-syntax`, alongside the React and Hooks rules. Oxlint has
counted suppression machinery, but its `--fix` path automatically prunes stale counts,
and a missing implicit `oxlint-suppressions.json` does not fail a clean run. Its
suppression-generation and pruning switches are hidden from the public CLI help.
Those contracts cannot replace the required file and explicit-prune-only behavior for the
rules retained in ESLint. The committed ESLint counts only shrink.

The quality pass uses Oxlint's public JSON diagnostics on the checked files, including the
final bytes after cofix. `oxlint-quality-baseline.json` holds counts by path and rule. Extra
diagnostics fail the check. When the count drops, reduce or remove the entry in the same
change. Both check and fix require the ledger and leave its bytes alone. During first activation,
an error rule added to `.oxlint-quality.json` may record counts for unchanged source files already
tracked at the merge base. The native check requires an exact count. The PR static check refuses
counts for added or changed files during activation and all growth after the rule appears in the
configuration. Delivery checks for
source and ledger changes that cross on `main` and the pull request. The historical counts
record existing syntactic matches, which can include intentional handling of cleanup or
observational failures. An intentional new instance whose full contract the rule cannot
observe can use a reasoned `oxlint-disable-next-line` naming that rule.

The native Oxlint suppression file is implicit for every invocation, including other
passes and the initial `--fix`. Oxlint 1.93 prunes entries for rules that a pass did not
run on a linted file, so using that shared file would erase another pass's ledger.
The runner refuses an implicit `oxlint-suppressions.json` before starting. The quality
pass uses the public diagnostic output.

The product pilot counts stock complexity over 12, functions over 80 non-blank, non-comment
lines (including IIFEs), nesting over 4 and more than four parameters. It covers TS and TSX
under `src/`, excluding declarations, specs, tests, mocks, `setupTests.ts`, `__tests__/` and
`testing/`. The historical 20/100/4 checks and their existing warning and exclusion scopes
still run through `.oxlint-plugins.json`. The counted limits detect when another function
crosses a cap. Review compares changes to functions already above a cap with their merge-base
definitions. Multiple explicit `boolean` slots, including optional annotations and unannotated
literal boolean defaults, need named options. A function passed directly as a callback or
annotated with an imported callback type takes its parameter shape from that contract.

In the product pilot the stock assertion ban diagnoses TypeScript's postfix `!`. Existing fixes from native
`typescript/no-unnecessary-type-assertion` still remove assertions the type checker finds
redundant. A non-null assertion that changes a type needs a guard or an explicit invariant.
The stock type-aware `typescript/no-unsafe-type-assertion` rule checks narrowing casts in
selected product directories in `.oxlint-quality.json`. The scope includes whole modules,
selected WorkspaceShell layers, shared layout and UI components, helpers, and routes. It follows
the same TS and TSX product exclusions. Check the stock diagnostics before admitting a directory.
Review casts backed by runtime invariants such as the FLAC encoder's single-bit mask. Prefer a
compiler-visible guard. When TypeScript cannot infer the invariant, use a rule-specific
directive that explains it.
The stock type-aware generic rule reports parameters that establish no type relationship.
The quality pass counts `no-else-return` findings when a preceding branch already returns on every
path. It allows `else if` chains and keeps `else` branches that prevent fall-through.
The product pilot also reports direct calls to the global `Boolean`, `String`, and
`Number` constructors with `new`. Oxlint 1.93 can turn these objects into primitives
in direct fix mode, which changes truthiness or runtime type. Both `pnpm lint` and
`pnpm lint:fix` run the quality pass in check mode.
The stock `eslint/prefer-object-has-own` rule also stays in the read-only quality pass.
With a nullish receiver, the legacy call can coerce the key before throwing.
`Object.hasOwn` throws before coercing the key.

The product pilot uses stock `eslint/no-unreachable-loop` to report classic `for` and `while`
loops whose bodies always exit before the next iteration. `for...of` and `for...in` can
intentionally read the first entry, and `do...while` can express a guarded single pass.
Those forms use the rule's built-in ignore option. Oxlint leaves the reported loops unchanged
in direct fix mode so the author can check which path should reach the next iteration.

The product quality pass uses stock `eslint/no-sequences` to catch implicit comma expressions.
It allows deliberate forms such as `return (prepare(), result)` and comma expressions in
classic `for` initializers and updates. Oxlint leaves the reported expressions unchanged in
direct fix mode.

To convert control-flow ternaries in one handwritten TypeScript file, run Oxlint from
the repository root with the fixer configuration and no implicit `oxlint-suppressions.json`.

```sh
pnpm exec oxlint --config scripts/lint/oxlint-ternary-fix.json --disable-nested-config --fix path/to/file.ts
```

The fixer handles semicolon-terminated ternaries directly in function bodies and
preserves their existing line breaks. Statement branches may await calls, assign or
update values, or call an unmodified function by name. The named function must be
declared in the same body with an explicit `void` return type or a single expression
statement and no attached annotation. This prevents formatting from exposing
TypeScript assertion or `never` control flow. The original rule covers statement and
multiline forms. A second rule catches an assignment, update, or at least three call or
constructor expressions in one branch, ignoring nested function bodies. The same return
fixer serves both rules. Return ternaries with call or awaited-call branches become a guarded return
followed by the alternate return when the enclosing non-generator function declares its return
type. Ternaries used as statements still become `if` / `else`. Ternaries with attached comments,
wrapped ternaries, and other value expressions require manual review.

The focused command can report remaining findings after writing eligible changes.
Review the diff and run `pnpm format path/to/file.ts`. If the fix removes counted
diagnostics, shrink or remove their entries in `oxlint-quality-baseline.json` and
run `pnpm lint path/to/file.ts`.

The failure rules flag empty catches and direct success objects from handlers that do no
recovery. A detached catch keeps the original rejection observable when its remaining
statements preserve the unchanged promise on every successful exit the rule can prove.
The proof follows explicit local exits and awaited rejections in the same function.
An enclosing catch can absorb a failure that leaves the statement sequence and skip
the return. An inner catch can resume the sequence and reach the return.
Writes from a closure leave the promise identity unproven.
A supporting throw must leave the same function without interception by a handler
or replacement by a `finally` exit.
Returning `Promise.allSettled` with that promise exposes its rejection as explicit data.
A boolean value by itself cannot distinguish success from a conservative
predicate or policy. The boundary rule follows direct JSON parsing, a response with
local `fetch` or `Response` provenance, and the imported desktop bridge. Assigning the
result to `unknown` keeps the validation step explicit. Playwright admission checks
locally visible guards that would let the case finish without an assertion, including assertions
inside awaited Playwright steps with or without type wrappers. Fixed test
sleeps include Playwright's timeout, directly awaited timer promises and test helpers that
return only a delay. Tests that
measure a real observation window can use a line-scoped reason for the duration.

The stock Vitest assertion-presence pilot applies to TS and TSX specs and tests under `src/`,
excluding `*.e2e.spec.*`. It uses Vitest's default `expect`, `expectTypeOf`, `assert`, and
`assertType` names. Review still checks whether the assertion observes the case's claim.
The stock Vitest conditional-expect, focused-test, and disabled-test rules run on
Vitest specs and tests, excluding `*.e2e.spec.*`, `tests/e2e/`, `server/`, and `electron/out/`.
The admission rules reject `.only` and unconditional `.skip` on suites or cases.
`.todo`, `.skipIf`, and `.runIf` remain available. The local assertion
rule checks imported Vitest `expect`, including aliases, `soft`, and `poll`, and leaves
Chai getter assertions and static asymmetric matchers available. Oxlint 1.93 and the
[public Vitest ESLint rule](https://github.com/vitest-dev/eslint-plugin-vitest/blob/main/src/rules/valid-expect.ts)
report a raw async matcher promise assigned to a variable even when the test awaits the
same binding after advancing fake timers. The local rule verifies direct await or return,
or an immutable local binding observed later in the same block, including `Promise.all`.
Erased TypeScript wrappers preserve those observation routes.
An enclosing catch can handle an awaited rejection. A simple rethrow keeps it visible,
and returning the assertion promise delivers its later rejection to the runner. A
conditional await, rejection handler or `finally` exit that can let the test succeed
cannot establish observation. Complex promise control flow still requires review.

ESLint remains necessary for `@eslint-react/no-leaked-conditional-rendering`,
`@tanstack/query/no-void-query-fn`, `@tanstack/query/no-rest-destructuring`, and
`@typescript-eslint/naming-convention`: their existing behavior needs TypeScript
parser services that Oxlint's public JS-plugin API does not supply. Native tsgolint
does not expose its type checker to JS plugins. The recommended eslint-comments
rules also stay in ESLint: their blanket-directive diagnostics deliberately use
column `-1`, which Oxlint rejects as an out-of-range location.
Import ordering uses the unchanged public plugin under its supported `import-x-js/order`
alias. Its JSON resolver chain tries TypeScript before Node with `preserveSymlinks: false`,
preserving the former resolver factories' symlink behavior. The canonical settings and
six-extension scope live in `.oxlint-plugins.json` and feed ESLint's shared cofix loop.
No resolver-next setting remains to shadow that chain. Frozen resolver-factory probes
compare diagnostics, grouping, final bytes, and idempotence against the JSON configuration,
including resolved/unknown aliases and a discriminating Node fallback.

Import suppressions must name `import-x-js/order`; historical `import-x/order` directives
remain valid known-rule comments but do not suppress the new canonical ID. A rule-ID
migration must update actual directives and ledger entries together with its configuration.
The controlled compatibility probes deliberately show both IDs' behavior rather than
treating the alias as an upstream API failure. Core rules retain their ESLint implementations
for the remaining gaps. Native `id-length` rejects a lowercase one-character TypeScript
type alias that ESLint's core rule accepts. Native `typescript/consistent-return` now
flags void-valued returns with type-aware checking enabled, matching the configured
core rule on that probe; ESLint retains `consistent-return` so dependency bumps do not
also migrate lint rules. Native `no-invalid-this` and the configured
selector-based `no-restricted-syntax` have no equivalent in the installed rule schema.
The redundant `no-octal` rule is omitted: the configured module parser rejects legacy
numeric octals before rules run for every extension in its former glob
(`js`, `jsx`, `ts`, `tsx`, `mts`, `cts`), while accepting modern `0o` literals.
The integration proof uses that production parser and a fixture-owned type-aware
project admitting all six extensions; project-membership errors do not count as syntax proof.
String octal escapes are a separate parser restriction. Neither `mjs` nor `cjs` was in the rule's glob.
The configured naming rule is syntactic (PascalCase type parameters of at least two
characters), but the unchanged plugin still requires parser node maps; it is not moved
through a locally rewritten compatibility rule.

`preserve-caught-error`, `no-useless-computed-key`, and the size/depth/complexity
ceilings use stock native implementations in `.oxlint-plugins.json`. That pass has the
full previous ESLint scopes, including tooling and debt excluded from `.oxlintrc.json`.
The core IDs remain valid in inline directives. TypeScript-only ceilings, test and E2E
exemptions, and every size warning path retain their original ordering and severity.
The native warning paths are the authoritative size list. The integration spec checks
the complete warning tuples and the growth check compares membership with the merge base.
Keep every option in the warning override: Oxlint resets severity-only overrides to rule defaults. Preserve the 600/100/4/20 ceilings,
blank-line and comment skipping, and IIFE checks alongside warning severity. Warnings
continue to report instead of being disabled.

For `--fix`, the native Oxlint pass runs first, then ESLint owns all remaining fixes
in one existing fix loop. The runner explicitly selects this mode before loading
ESLint's config; checks clear inherited fix intent and use a separate content cache.
ESLint reads the canonical moved rules, settings, and ordered filename overrides
from `.oxlint-plugins.json`, retaining its parser and type-checking exclusions.
The moved native core rules are also projected into that fix loop; their check ownership
remains Oxlint. Prettier stays last alongside core, import-order, and public-plugin fixers. Formatting
can move a nested diagnostic beyond a next-line suppression, expose a comment that
needs another fix, or expand a compact function beyond its size limit. The shared
loop fixes exposed comments and reports remaining violations on the final text.
After that loop succeeds, the public-plugin Oxlint pass checks the final bytes without
fixing them. This preserves its CommonJS parser and missing/unsupported-target
admission contracts while ESLint remains the last writer.

Stock `eslint-plugin-prettier` works through Oxlint's public plugin API and produces
the same stable formatting on an independent formatting fixture. That support alone
does not replace the shared loop. For a compact function whose next-line directive
suppresses `no-useless-computed-key`, the stock combined native/Prettier fix invocation
returns success after formatting moves `return { ['key']: 1 };` beyond the directive.
A fresh check then rejects that computed key. A second fix invocation removes the
brackets, leaving `return { 'key': 1 };`, and a fresh check rejects its Prettier quote
formatting. The native fixer exists, but the invocation does not converge on final
bytes. The existing ESLint loop produces `return { key: 1 };` in one invocation and
passes the subsequent check. The maintained isolated CLI probes preserve these exact
counterexamples without adding an adapter or another production fix loop.

The React plugin consumes `settings['react-x']`, which still detects the installed
React version. Hooks consumes `settings['react-hooks']`, and the accessibility fork
consumes `settings['jsx-a11y-x']`. The unused legacy `settings.react.version = 'detect'`
is absent from the JS-plugin config because Oxlint validates that native setting as
a concrete version; ESLint retains its original settings.

Oxlint parses `.cjs` as CommonJS. Valid `require`/`module.exports` tooling remains
covered; ESM `export` syntax in a `.cjs` file is now rejected as invalid Node input.

`scripts/__tests__/oxlintPluginMigration.spec.ts` owns the live plugin migration and
parity probes with their workspace fixtures. Its cases run sequentially so one native
TypeScript program cannot discover a fixture that another case is about to delete.
`scripts/__tests__/lintQualityIntegration.spec.ts` owns the native quality diagnostics
and final-byte check and fix probes. Its cases use separate temporary fixture paths,
write the files before starting their lint processes, and delete them after those
processes exit. The config and warning specs keep read-only metadata checks and the
original parser's in-memory compatibility cases.
Typed fixture probes reset the public TypeScript parser caches after creating a new
file, so CI's single-run program snapshot includes that file without widening its project.

Native file-wide rule exemptions in `.oxlintrc.json` only shrink against the Git merge base.
The size-baseline check also preserves their enforcement and rejects new rule/path associations.
Remove an override when its final path is fixed.
