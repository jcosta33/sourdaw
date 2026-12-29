# Testing

TypeScript tests use **Vitest** and live under **`__tests__/`** folders (see §3). Choose the smallest test boundary that observes the behavior at risk.

---

## 1. Philosophy

- **Unit tests by default.** A pure transform needs input/output assertions with no collaborators. When the failure depends on a boundary, keep the real collaborators needed to observe it, including cross-module action routing, Automerge authority, history, or store projection. Double external seams such as hardware, OS I/O, and hosted services. Use the narrowest real path that would fail if the invariant broke.
- **Observe the outcome.** Assert both the promised result and ownership or non-effects when they matter: an earlier revision must not overwrite a newer one, a late async completion must not revive retired state, and grouped undo must preserve unrelated edits. Control completion explicitly and await the resulting observable; do not rely on fixed microtask counts. For combinatorial invariants, use reproducible seeded property cases and retain a failing seed.
- **Unit-first.** Playwright E2E lives under `tests/e2e/` and runs in the nightly. Prefer Vitest for behavior observable below the browser; use an environment that actually renders audio, uses hardware, or hosts the full UI when that is the claim. For an explicit debugging need, run the affected specs with `pnpm guard --profile broad -- pnpm test:e2e <spec>`.
- **E2E files take `test` and `expect` from `tests/e2e/e2eTest.ts`.** That module is the one place a per-test fixture reaches every test, so importing them from `@playwright/test` bypasses it; `scripts/__tests__/e2eSharedTestFixture.spec.ts` enforces the import. Type-only names still come from `@playwright/test`.
- **Ad-hoc live-UI probes.** Keep one-off scripts and screenshots in the artifact workspace outside the checkout. Follow the lane setup and guarded execution steps in the [Playwright UI bridge skill](../.agents/skills/playwright-ui-bridge/SKILL.md).
- **Production browser lint admission remains open.** `tests/production-e2e/` is covered by `tests/tsconfig.json` and its Playwright config, but the full Oxlint and ESLint targets and the ESLint browser override admit only `tests/e2e/`. Bring the production suite into both lint paths in a separate change.
- **Browser specs run against the dev server in every workflow.** The nightly shards and local runs use the dev server throughout. The harness keeps an opt-in built mode selected by `CI` together with `E2E_SPECS` (a JSON list of spec paths); it serves `vite build --mode e2e` through `vite preview`, and `SOURDAW_SHARED_E2E_BUILD=1` only swaps that build command for `node scripts/sharedE2eBuild.ts prepare`. No CI workflow sets `E2E_SPECS` now; local runs and the nightly keep the dev server. A build serves no `/src/...` module URLs, so any file that loads one at runtime (itself, through a helper, or through an HTML probe) is listed in `tests/e2e/devServerOnlySpecs.ts`. `scripts/__tests__/e2eDevServerOnlySpecs.spec.ts` fails when a file loads a `/src/...` URL without being listed, or stays listed after it stops.
- **Browser performance gates observe the product, not the runner.** Main-thread work the product can split, defer or move off-thread keeps an absolute ceiling, such as the 50 ms long-task line: exceeding it is a product defect to fix by splitting the work. A single third-party operation the product cannot split is bounded against the same operation measured in the same page and run (a robust figure from several standalone samples, plus a stated margin, derived from measured shares and written beside the constant, for the work that has to share its task). Never gate a task with a bare wall-clock ceiling that it reaches only on a slower runner. That gate measures runner speed, and its failure points at no product change. Record every figure in the spec's attachment, and say in a comment which gates block and why.
- **Browser specs run with reduced motion.** `playwright.config.ts` emulates `prefers-reduced-motion: reduce`, so decorative transitions do not add a fixed wait to every boot. The product must honour that preference wherever motion delays interaction, such as the launch overlay's exit. A spec that asserts a full-motion path opts back in with `test.use({ reducedMotion: 'no-preference' })`, as `tests/e2e/launchFlows.spec.ts` does for the launch fade.
- **Two reference hosts, no test-only privilege.** Surfaces that have to hold in both hosts are proven in both. `tests/e2e/agentWorkspace.spec.ts` drives the agent workspace in the standalone browser — chat composer, Agent bottom tab, approval card, A/B comparison, revert — against an OpenAI-compatible endpoint on loopback admitted through `configureCloudProvider`. `pnpm desktop:agent-proof` (`scripts/proveDesktopAgentWorkspace.ts`, nightly only) drives the same flow in the packaged Electron app over the DevTools protocol, admitting the same endpoint through the Preferences AI form because the packaged renderer has no `/src/...` to import, and streaming one explain-mode answer back from it — as `tests/e2e/aiConfirmApplyUndo.spec.ts` does for the browser host — because admission alone is a local write and proves no round trip. Neither adds a hook, a test id, or a relaxed policy to the app or the preload: a proof that needs a privilege the product does not ship is proving something the product is not.
- **Specs follow the owner.** Put each spec in **`__tests__/`** inside the folder that owns the behavior. A source-matched name is the default for one subject; a named behavior spanning several subjects may have its own integration spec there. Do **not** place `*.spec.ts` beside production files.
- **Double only what the claim can exclude.** A unit use-case test can replace repositories; a repository test can replace `#/utils/desktopBridge` or `AudioContext`. Keep real collaborators when their interaction is the subject. Mocks of Web Audio calls prove wiring and requested parameters, not rendered sound or latency.
- **Real domain types in tests.** Event payloads and `AppError` values are constructed for real in tests. They are cheap, correct, and faking them hides bugs.

---

## 2. What we test, what we do not

**Test:**

- Use cases — orchestration logic in `useCases/`
- Repositories — all I/O, with their external dependency mocked
- Transformers — pure mapping functions in `transformers/`
- Services and validators — pure business logic in `services/` and `validators/`
- Stores — the custom `Store<T>` class and its backing storage
- Event subscribers — files that call `eventBus.on(...)`
- Engine classes — `TrackNode`, scheduler classes, anything in `engine/`, with `AudioContext` mocked
- Presentation hooks — thin wrappers over `useStore` and similar
- Presentation components — rendering + user interaction
- Presentation helpers — pure utility functions

**Use the environment required by the claim:**

- Real Automerge authority, history, and store projection belong in a focused Vitest test when their interaction is the obligation. A grouped undo with a later peer edit must replay the real group and inspect the raw document and projected state.
- A rendered view may use a real store when the subscription or user-visible projection is the obligation. Isolate and restore that store for each test.
- Native IPC round trips, rendered Web Audio output, timing, and hardware behavior need their actual host or a suitable dedicated harness. A fake bridge or `AudioContext` establishes only the calls it records. On the TS side, code review covers audio-thread constraints; `crates/daw-dsp` RT paths use `assert_no_alloc`.
- Tests of the DI Container's lazy-proxy behavior are outside ordinary use-case tests; register dependencies before reading them.

---

## 3. File layout

Tests live in **`__tests__/`** subfolders **inside** the folder that owns the code under test (same “concept” as the implementation: `useCases`, `repositories`, a presentation `views` segment, etc.).

**Rule:** For a single `path/to/SourceFile.ts` subject, default to `path/to/__tests__/SourceFile.spec.ts`. For a behavior spanning several subjects, name the spec after that behavior in the owning folder's `__tests__/`. Use `*.spec.tsx` for components.

**Imports:** From `useCases/__tests__/addTrack.spec.ts`, import the subject with a **sibling-relative** path — e.g. `import { addTrack } from '../addTrack';`.

**Module-wide** shared utilities (dummy factories, module-local mocks) live in **`src/modules/<Module>/__tests__/`** at the **module root** and are imported from deeper specs with relative paths (e.g. `../../__tests__/TrackDummy`).

**Cross-module** test utilities (mock `AudioContext`, shared helpers) live in **`src/helpers/__tests__/`**. DI and event **runtime test helpers** (not specs) live in **`src/infra/di/testing/`** and **`src/infra/events/testing/`**.

**Knip** includes test files in the default project graph. Its Vitest plugin
registers `*.spec.*` and `*.test.*` files as entry points automatically, so do
not exclude them from `project`. The shipped `src` patterns in `knip.json`
end with `!` for production mode; the unsuffixed `scripts` pattern remains
comprehensive-only. Dead-code audits are repository-wide and explicit-only. Run
`pnpm deps:unused` or `pnpm deps:unused:production` after installing both dependency sets from the
[README setup](../README.md).

```text
src/modules/Arrangement/
├── __tests__/
│   ├── TrackDummy.ts              # module-wide dummy factory
│   └── ClipDummy.ts
├── useCases/
│   ├── __tests__/
│   │   ├── addTrack.spec.ts
│   │   └── removeTrack.spec.ts
│   ├── addTrack.ts
│   └── removeTrack.ts
├── repositories/
│   └── trackTemplate/
│       ├── __tests__/
│       │   ├── loadTrackTemplates.spec.ts
│       │   └── trackTemplates.spec.ts
│       ├── helpers.ts
│       ├── loadTrackTemplates.ts
│       └── saveTrackTemplates.ts
├── transformers/
│   ├── __tests__/
│   │   └── automationTransformers.spec.ts
│   └── automationTransformers.ts
└── presentations/
    └── hooks/
        ├── __tests__/
        │   └── useTracks.spec.tsx
        ├── useTrackMuteToggle.ts
        ├── useTracks.ts
        └── useTimelineInteractions.ts
```

Nested UI folders follow the same pattern (e.g. `presentations/views/TrackHeader/__tests__/InlineTrackName.spec.tsx` next to `TrackHeader/InlineTrackName.tsx`).

---

## 4. Naming convention

Every `it` block describes the behaviour under test concisely, using direct verb phrases or `should`/`should not`:

- `it('removes the track and emits TrackRemovedEvent')`
- `it('should not emit when the store is empty')`
- `it('throws InvalidTempoError when bpm is below 20')`

---

## 5. Dependency injection in tests

The business layer uses the `inject()` DI pattern (see `docs/architecture/03-typescript-module.md §4.11`). Tests for injectable functions **must** use the companion test helpers rather than `vi.mock()`:

- **`inject(deps)(factory)`** — `#/infra/di/inject` — curried DI wrapper. The first call takes a dependency map, the second takes a factory that receives resolved deps. The wrapped function carries internal DI metadata used by the test seam.
- **`injectDependencies(subject, mocks)`** — `#/infra/di/testing/injectDependencies` — calls `Container.clear()` and registers mocks against the subject's dependencies. Throws if a declared dependency is missing from `mocks`. Returns the subject for chaining.
- **`spy<T>()`** — `#/infra/di/testing/spy` — creates a typed lazy spy. Every accessed method is a cached `vi.fn()` typed to the original signature; configure those mocks after access. The helper takes no overrides argument.

### When to use which

| Subject under test                                              | Mock its deps with                                                        |
| --------------------------------------------------------------- | ------------------------------------------------------------------------- |
| An injectable (function wrapped in `inject()`)                  | `spy<T>()` + `injectDependencies()`                                       |
| A module outside the inject map (`#/utils/desktopBridge`, etc.) | `vi.mock(modulePath, ...)`                                                |
| Thin static same-module repos used by an injectable             | `vi.mock` on those repo modules is OK when they are not in the inject map |

Do not mix `vi.mock()` with `injectDependencies()` for the same dependency. Pick one.

### Mocking a contract barrel

A `vi.mock` of another module's contract barrel (`useCases`, `stores`, `events`, `ports`, `presentations/views`) whose factory lists every export by hand goes stale silently. Anything added to that barrel later resolves to `undefined` in this spec. For a view that means React throws on render, so **every** test in the mocking file reds — in a module the author's diff never touched. That is not hypothetical: adding `MissingMediaPanel` to `Project/presentations/views` took out all 13 tests in `WorkspaceShell/…/TransportBar.spec.tsx`.

Two shapes are correct, and the cheap one is first:

```ts
// 1. Name every export the spec's module graph actually imports from the barrel.
//    Costs nothing at import time — the factory still replaces the whole barrel.
//    Use this when the barrel is heavy, or when the point of the mock is that the
//    real module must not load (`src/app/__tests__/App.spec.tsx` is the example).
vi.mock('#/modules/Project/presentations/views', () => ({
    RecentProjectsMenu: () => <div data-testid="recent-projects" />,
    ArrangementSelector: () => <div data-testid="arrangement-selector" />,
    MissingMediaPanel: () => <div data-testid="missing-media-panel" />,
}));

// 2. Spread the original first, then override only what you stub. Later additions
//    resolve to the real export instead of `undefined`. This loads the real module
//    and its graph, so measure before using it on a heavy barrel — on
//    `ArrangeView.spec.tsx` the spread costs +75% wall time.
vi.mock('#/modules/Project/presentations/views', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/presentations/views')>()),
    RecentProjectsMenu: () => <div data-testid="recent-projects" />,
}));
```

What decides between them is faithfulness, not preference. A hand-listed stub must behave correctly for every name the tested path can reach: a factory that returns an `Error`, a type guard, a sentinel constant, or a journal write cannot be a bare `vi.fn()` standing in for it. When the spec does not intend to change that behaviour, shape 2 is the correct repair — spreading the real barrel keeps every untouched export faithful for free — rather than transcribing more names by hand to chase the drift.

`pnpm test:barrel-mocks` enforces this for `presentations/views`, `stores`, `events`, `ports`, and `useCases` barrels: it walks each spec's module graph and fails when a non-spread factory omits a name that graph imports. No spec mocks an `events` contract barrel today — that kind is gated pre-emptively, not because it has been observed clean, so the tree's first `events` mock is caught by this gate the moment it goes stale rather than needing a later change to start checking it. Its focused guard spec covers the checker. The failure names the spec, barrel, missing export, and consuming module, then prints the three remedies, including a reasoned `exemptions` row in `scripts/checkBarrelMockCoverage.ts` — that row mutes only the export names it lists, not the whole (spec, barrel) pair, so a name outside the list still violates. `--all` is the same scan as the default gate now that every contract barrel kind is enforced. Background: PR #1572, issue #1393, #2364.

### Canonical test shape for an injectable

```typescript
// Pattern for Arrangement/useCases/publishTrackRemoved.ts:
// inject only ArrangementEventBus; thin repos stay static imports (often vi.mock'd).
import { describe, it, expect } from 'vitest';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { spy } from '#/infra/di/testing/spy';
import { type ArrangementEventBus } from '../arrangementEventBus';
import { publishTrackRemoved } from '../publishTrackRemoved';

describe('publishTrackRemoved', () => {
    it('should emit track.removed with the removed track id', async () => {
        const eventBus = spy<Pick<ArrangementEventBus, 'emit'>>();
        injectDependencies(publishTrackRemoved, { eventBus });

        await publishTrackRemoved({ trackId: 'track-1' });

        expect(eventBus.emit).toHaveBeenCalledWith('track.removed', { trackId: 'track-1' });
    });
});
```

Notes on this shape:

- `spy<Pick<ArrangementEventBus, 'emit'>>()` builds the typed mock for the declared dependency; the event bus class is abstract, so take the narrow shape the subject declares rather than passing the class as the spy's type.
- `injectDependencies` mocks **only** the inject map keys (here `eventBus`). Static repo imports are mocked with `vi.mock` when needed.

---

## 6. How to test each layer

Subsections with a single owning spec link it under `src/`; pattern summaries describe the testing
approach instead. Code excerpts are copied from the linked spec, any elided imports, module mocks
or setup helpers are stated beside the excerpt, and the linked spec file is the source of truth.

### 6.1 Use cases

Use cases take two shapes. `src/modules/Arrangement/useCases/addTrack.ts` is a plain exported
function: it reads and writes the track store through the static `getTrackState` and `setTrackState`
repository imports, with no `inject()` wrapper and no event. Its owning spec replaces those two
repository modules with `vi.mock`. Use the canonical `spy<T>()` + `injectDependencies()` shape from
§5 for an injectable use case such as `publishTrackRemoved`, and use `vi.mock` for static repository
imports such as `addTrack`'s. Never `vi.mock()` an injected dependency.

The owning spec is [addTrack.spec.ts](../src/modules/Arrangement/useCases/__tests__/addTrack.spec.ts):

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { getTrackState } from '../../repositories/track/getTrackState';
import { setTrackState } from '../../repositories/track/setTrackState';
import { addTrack } from '../addTrack';

import type { TrackState } from '../../repositories/track/getTrackState';

vi.mock('../../repositories/track/getTrackState', () => ({
    getTrackState: vi.fn<typeof getTrackState>(),
}));
vi.mock('../../repositories/track/setTrackState', () => ({
    setTrackState: vi.fn<typeof setTrackState>(),
}));

function createTrackState(overrides: Partial<TrackState> = {}): TrackState {
    return { tracks: [], selectedTrackId: null, ghostClips: [], ...overrides };
}

describe('addTrack', () => {
    beforeEach(() => {
        vi.mocked(getTrackState).mockReset();
        vi.mocked(setTrackState).mockReset();
    });

    it('should return null and not write when track state is missing', () => {
        vi.mocked(getTrackState).mockReturnValue(null);

        expect(addTrack({ name: 'Drums', kind: 'audio' })).toBeNull();
        expect(setTrackState).not.toHaveBeenCalled();
    });

    it('should append track and select it by default', () => {
        vi.mocked(getTrackState).mockReturnValue(createTrackState());

        const result = addTrack({ name: 'Lead', kind: 'midi' });

        expect(result).not.toBeNull();
        expect(setTrackState).toHaveBeenCalledWith({
            tracks: [result],
            selectedTrackId: result!.id,
            ghostClips: [],
        });
        expect(result).toMatchObject({ name: 'Lead', kind: 'midi' });
    });

    it('should append track without changing selection when selection is disabled', () => {
        vi.mocked(getTrackState).mockReturnValue(createTrackState({ selectedTrackId: 'track-existing' }));

        const result = addTrack({ name: 'Master', kind: 'master', select: false });

        expect(result).not.toBeNull();
        expect(setTrackState).toHaveBeenCalledWith({
            tracks: [result],
            selectedTrackId: 'track-existing',
            ghostClips: [],
        });
        expect(result).toMatchObject({ name: 'Master', kind: 'master' });
    });
});
```

### 6.2 Repositories — desktop IPC

Subject: `src/modules/CrdtDocument/repositories/nativeCrdtPersistence/nativeCreateProject.ts` — wraps the module's `invokeCommand` adapter.

Mock `invokeCommand` at the repository-folder boundary. The current owning spec is
[nativeCrdtPersistence.spec.ts](../src/modules/CrdtDocument/repositories/nativeCrdtPersistence/__tests__/nativeCrdtPersistence.spec.ts);
it replaces `../invokeCommand` and exercises the commands through that seam:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { invokeCommand } from '../invokeCommand';
import { nativeApplyChange } from '../nativeApplyChange';
import { nativeCreateProject } from '../nativeCreateProject';
import { nativeGetDocumentState } from '../nativeGetDocumentState';
import { nativeLoadBundle } from '../nativeLoadBundle';
import { nativeMergeBundle } from '../nativeMergeBundle';
import { nativeSaveBundle } from '../nativeSaveBundle';

vi.mock('../invokeCommand', () => ({
    invokeCommand: vi.fn(),
}));

describe('nativeCrdtPersistence repository', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('nativeApplyChange should pass the change bytes through untouched', async () => {
        vi.mocked(invokeCommand).mockResolvedValue(true);
        const changeBytes = new Uint8Array([1, 2, 3]);
        const result = await nativeApplyChange('doc1', changeBytes);
        expect(invokeCommand).toHaveBeenCalledWith('collab_apply_change', { docId: 'doc1', changeBytes });
        expect(vi.mocked(invokeCommand).mock.calls[0]?.[1]?.changeBytes).toBe(changeBytes);
        expect(result).toBe(true);
    });

    it('nativeCreateProject should call the desktop invoke seam', async () => {
        vi.mocked(invokeCommand).mockResolvedValue(true);
        const result = await nativeCreateProject('My Project', 48000);
        expect(invokeCommand).toHaveBeenCalledWith('collab_create_project', { name: 'My Project', sampleRate: 48000 });
        expect(result).toBe(true);
    });

    it('nativeGetDocumentState should call the desktop invoke seam', async () => {
        vi.mocked(invokeCommand).mockResolvedValue({ some: 'data' });
        const result = await nativeGetDocumentState('doc1');
        expect(invokeCommand).toHaveBeenCalledWith('collab_get_document_state', { docId: 'doc1' });
        expect(result).toEqual({ some: 'data' });
    });

    it('nativeGetDocumentState should return null if no result', async () => {
        vi.mocked(invokeCommand).mockResolvedValue(null);
        const result = await nativeGetDocumentState('doc1');
        expect(result).toBeNull();
    });

    it('nativeLoadBundle should call the desktop invoke seam and map to DocumentBundle', async () => {
        vi.mocked(invokeCommand).mockResolvedValue({
            doc1: [1, 2],
            doc2: [3, 4],
        });
        const bundle = await nativeLoadBundle('/path/test.sdaw');
        expect(invokeCommand).toHaveBeenCalledWith('collab_load_bundle', { path: '/path/test.sdaw' });
        expect(bundle?.get('doc1')).toEqual(new Uint8Array([1, 2]));
        expect(bundle?.get('doc2')).toEqual(new Uint8Array([3, 4]));
    });

    it('nativeLoadBundle should return null if no result', async () => {
        vi.mocked(invokeCommand).mockResolvedValue(null);
        const bundle = await nativeLoadBundle('/path/test.sdaw');
        expect(bundle).toBeNull();
    });

    it('nativeMergeBundle should call the desktop invoke seam', async () => {
        const mockResult = { mergedDocIds: ['doc1'], newDocIds: ['doc2'] };
        vi.mocked(invokeCommand).mockResolvedValue(mockResult);
        const bundle = await nativeMergeBundle('/path/test.sdaw');
        expect(invokeCommand).toHaveBeenCalledWith('collab_merge_bundle', { path: '/path/test.sdaw' });
        expect(bundle).toEqual(mockResult);
    });

    it('nativeSaveBundle should call the desktop invoke seam', async () => {
        vi.mocked(invokeCommand).mockResolvedValue(true);
        const result = await nativeSaveBundle('/path/test.sdaw');
        expect(invokeCommand).toHaveBeenCalledWith('collab_save_bundle', { path: '/path/test.sdaw' });
        expect(result).toBe(true);
    });
});
```

If the repository checks `isDesktopRuntime()` and short-circuits outside the desktop shell, also mock that helper (`#/utils/desktopRuntime`) and test both branches.

### 6.3 Repositories — Web Audio

Web Audio code is built on `AudioContext` and its node types. Use the mock `AudioContext` (see
§7.4) or the engine's own composition harness, and assert on node wiring and parameter calls; a
mock proves the calls it records, not rendered sound or latency.

`src/modules/AudioEngine/repositories/createWebAudioEngine.ts` does not export
`createWebAudioEngine`. Its engine factory is
`composeWebAudioEngine(isFaustModule, providedContext?)`, which returns `{ engine, internals }`; the
file also exports the `WebAudioEngineInternals` type and `AudioEngineInternalsToken`.
The owning [createWebAudioEngine.spec.ts](../src/modules/AudioEngine/repositories/__tests__/createWebAudioEngine.spec.ts)
is correspondingly larger: it builds the topology through
`createAudioEngineTopologyTestHarness` (imported as `createAudioEngine`), mocks `TrackNode`, and
uses the `AudioContext` mock's node helpers to observe the engine's own routing. Take the setup
from that spec instead of shortening the topology into a fake example.

### 6.4 Repositories — storage-backed

For repositories that read/write through a `Store<T>`, prefer the injected `MemoryStorage` when the
test needs an isolated store. Do not mock `Store` itself — the class is small and well-tested in
isolation (§6.7).

The track-template repository now lives in
`src/modules/Arrangement/repositories/trackTemplate/` (`loadTrackTemplates.ts`,
`saveTrackTemplates.ts`, and the `storage` local-storage helper in `helpers.ts`). Its owning
[trackTemplates.spec.ts](../src/modules/Arrangement/repositories/trackTemplate/__tests__/trackTemplates.spec.ts)
mocks `../helpers` with `vi.fn()` `get`/`set` methods instead of clearing `localStorage`:

```typescript
vi.mock('../helpers', () => ({
    storage: {
        get: vi.fn(),
        set: vi.fn(),
    },
}));
```

The spec defines a `createTemplate` helper and calls `vi.resetAllMocks()` in `beforeEach`; imports
and those helpers are elided here. Its save case is:

```text
    describe('saveTrackTemplates', () => {
        it('should persist the given templates to storage', () => {
            const templates = [createTemplate()];
            saveTrackTemplates(templates);
            expect(storage.set).toHaveBeenCalledWith(templates);
        });
    });
```

Load cases cover empty storage, valid templates, malformed JSON and invalid entries, dropping bad
entries while keeping valid neighbours. If a repository is not designed to accept its storage by
injection, that is a refactor to request, not a reason to write a worse test.

### 6.5 Transformers

Subject: `src/modules/Arrangement/transformers/automationTransformers.ts` — pure math.

The owning
[automationTransformers.spec.ts](../src/modules/Arrangement/transformers/__tests__/automationTransformers.spec.ts)
uses a small `pt` helper and asserts values and shapes:

```typescript
import { describe, expect, it } from 'vitest';

import { type AutomationPoint } from '../../models/AutomationViewTypes';
import { generateShapePoints, getAutomationRegions, interpolateAutomationValue } from '../automationTransformers';

function pt(
    beat: number,
    value: number,
    curve: AutomationPoint['curve'] = 'linear',
    tension = 0,
    stairSteps?: number
): AutomationPoint {
    return stairSteps !== undefined ? { beat, value, curve, tension, stairSteps } : { beat, value, curve, tension };
}

describe('interpolateAutomationValue', () => {
    it('should return the first value when both points share the same beat', () => {
        const param = pt(2, 0.25);
        expect(interpolateAutomationValue(param, { ...param, value: 0.75 }, 2)).toBe(0.25);
    });

    it('should interpolate linearly by default', () => {
        expect(interpolateAutomationValue(pt(0, 0), pt(4, 1), 2)).toBeCloseTo(0.5);
    });

    it('should hold the first value for step curves until the next point', () => {
        expect(interpolateAutomationValue(pt(0, 0.2, 'step'), pt(2, 0.8, 'step'), 1)).toBe(0.2);
    });
```

This excerpt ends inside the `interpolateAutomationValue` describe; the rest of the spec covers
stairs, legacy curves, smooth curves, the shape generators and `getAutomationRegions`, and the full
file is the source of truth.

No mocks. No `beforeEach`. Input in, output out.

### 6.6 Validators and services

Treat exactly like transformers — pure functions, no mocks, input/output assertions. One file per validator, one `describe` per exported function.

### 6.7 Stores (`#/infra/store`)

Subject: `createStore` / `useStore` under `src/infra/store/`.

Test the observable contract against the real factory: initial snapshot, `set`, subscribe/unsubscribe (and storage adapters if used). Prefer existing tests under `src/infra/store/` as the pattern source over inventing a parallel `Store` class path.

### 6.8 Event subscribers

Files that wire a domain handler via `eventBus.on(...)`. Choose the narrowest bus seam for the
claim: a real `createEventBus()` from `#/infra/events/createEventBus` when the EventBus contract is
the subject, or typed `createMock` collaborators when the subscriber's hydration and side effects
are the subject. The current Toaster spec uses the latter, with module mocks for the stores and
device controls. Do not cross product-module boundaries.

Its owning
[toasterSubscriber.spec.ts](../src/modules/Toaster/useCases/__tests__/toasterSubscriber.spec.ts)
defines a typed bus shape and a helper that captures the registered handler; imports, the module
mocks and the fixture helpers are elided here:

```typescript
type LifecyclePayload = { deviceId: string; deviceType: string };

type EventBusShape = {
    on: (
        event: 'audioDevice.loaded' | 'audioDevice.removed',
        handler: (payload: LifecyclePayload) => void
    ) => () => void;
};

/** Capture the handler the subscriber registered for a given event. */
function handlerFor(eventBus: MockObject<EventBusShape>, event: string): (payload: LifecyclePayload) => void {
    const call = eventBus.on.mock.calls.find((c) => c[0] === event);
    if (!call) {
        throw new Error(`no subscription registered for ${event}`);
    }
    return call[1];
}
```

The subscriber takes `{ eventBus, logger }`:

```text
    it('subscribes to audioDevice.loaded and audioDevice.removed', () => {
        const eventBus = createMock<EventBusShape>();
        eventBus.on.mockReturnValue(vi.fn<() => void>());

        initToasterSubscribers({
            eventBus,
            logger: createMock<Logger>(),
        });

        expect(eventBus.on).toHaveBeenCalledWith('audioDevice.loaded', expect.any(Function));
        expect(eventBus.on).toHaveBeenCalledWith('audioDevice.removed', expect.any(Function));
    });
```

That test sits inside `describe('initToasterSubscribers')`; its imports and `beforeEach` are elided.
Side-effect cases call `handlerFor(...)` and assert delegated work such as `disposeToasterDevice`;
the module mocks make those effects observable.

### 6.9 Presentation hooks

Subject: `src/modules/Arrangement/presentations/hooks/useTracks.ts` — thin wrapper over `useStore` reading `trackStore`.

For this hook's isolated mapping test, mock the `useStore` subscription seam and the store module,
as the current spec does, and use `@testing-library/react`'s `renderHook`. When subscription,
projection, or action-to-view behavior is the obligation, use the real store and reset it between
tests. The owning
[useTracks.spec.tsx](../src/modules/Arrangement/presentations/hooks/__tests__/useTracks.spec.tsx)
is:

```typescript
import { renderHook } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { useTracks } from '../useTracks';

const mocks = vi.hoisted(() => ({
    useStore: vi.fn(),
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: mocks.useStore,
}));

vi.mock('../../../stores/trackStore', () => ({
    trackStore: {},
}));

describe('useTracks', () => {
    it('returns tracks and selectedTrackId from store', () => {
        const mockTracks = [{ id: 't1', name: 'Track 1' }];
        mocks.useStore.mockReturnValue({
            tracks: mockTracks,
            selectedTrackId: 't1',
        });

        const { result } = renderHook(() => useTracks());

        expect(result.current.tracks).toEqual(mockTracks);
        expect(result.current.selectedTrackId).toBe('t1');
    });

    it('returns empty defaults if store is empty', () => {
        mocks.useStore.mockReturnValue({
            tracks: [],
            selectedTrackId: null,
        });

        const { result } = renderHook(() => useTracks());

        expect(result.current.tracks).toEqual([]);
        expect(result.current.selectedTrackId).toBeNull();
    });
});
```

### 6.10 Presentation components and views

Use `@testing-library/react` from the user's perspective.

- **Leaf components** should not import useCases or business stores — they take props from a **view/hook**; test the rendered output and interaction for those props. `PeerPresenceRow` is a leaf with no store or use-case import.
- **Views/hooks** may call use cases; mock them for presentation-only assertions, or keep the action and store path real when the user-visible interaction is the assertion.

The owning
[PeerPresenceRow.spec.tsx](../src/modules/Collaboration/presentations/components/__tests__/PeerPresenceRow.spec.tsx)
drives the row with props and asserts the labels:

```typescript
import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';

import { PeerPresenceRow } from '../PeerPresenceRow';

describe('PeerPresenceRow', () => {
    it('should render', () => {
        render(<PeerPresenceRow name="Ada" color="#7fc8a0" isConnected isHost={false} syncHealth="converging" />);
        expect(screen.getByText('Ada')).toBeInTheDocument();
        expect(screen.getByText(/live/i)).toBeInTheDocument();
    });

    it('shows a host badge when isHost is true', () => {
        render(<PeerPresenceRow name="Ada" color="#7fc8a0" isConnected isHost syncHealth="converging" />);
        expect(screen.getByText('host')).toBeInTheDocument();
    });

    it('omits the host badge when isHost is false', () => {
        render(<PeerPresenceRow name="Ada" color="#7fc8a0" isConnected isHost={false} syncHealth="converging" />);
        expect(screen.queryByText('host')).not.toBeInTheDocument();
    });

    it('shows an idle indicator when not connected', () => {
        render(
            <PeerPresenceRow name="Bob" color="#7fc8a0" isConnected={false} isHost={false} syncHealth="converging" />
        );
        expect(screen.getByText(/idle/i)).toBeInTheDocument();
    });

    it('shows both the idle indicator and the host badge together', () => {
        render(<PeerPresenceRow name="Cy" color="#7fc8a0" isConnected={false} isHost syncHealth="converging" />);
        expect(screen.getByText(/idle/i)).toBeInTheDocument();
        expect(screen.getByText('host')).toBeInTheDocument();
    });

    it('labels a connected diverged peer distinctly from a live peer', () => {
        render(<PeerPresenceRow name="Dee" color="#7fc8a0" isConnected isHost={false} syncHealth="diverged" />);

        expect(screen.getByText(/diverged/i)).toBeInTheDocument();
        expect(screen.queryByText(/^live$/i)).not.toBeInTheDocument();
    });
});
```

### 6.11 Engine classes

Subject: `src/modules/AudioEngine/engine/TrackNode.ts` — constructs an audio graph from an `AudioContext`.

Pass a mock `AudioContext` (see §7.4) via the constructor `deps`. Assert on the node connections and parameter calls — these are the only observable outputs of the class until the audio thread runs.

Assert a parameter call's time only when the claim is timing, and then assert the frame it lands on, never the raw `ctx.currentTime` (see `.agents/skills/test-design/SKILL.md` rule 8).

The owning
[TrackNode.spec.ts](../src/modules/AudioEngine/engine/__tests__/TrackNode.spec.ts) builds a full
`TrackNodeDeps` fixture in `beforeEach` and stubs the Web Audio globals. This excerpt elides the
imports, the `#/modules/PluginHost/useCases` module mock, the `createNoopAudioDeviceRuntimeSink`
helper and the `makeEngineCollaborators` helper:

```typescript
describe('TrackNode', () => {
    let ctx: ReturnType<typeof createMockAudioContext>;
    let deps: TrackNodeDeps;

    beforeEach(() => {
        setAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        ctx = createMockAudioContext();

        (global as any).AudioWorkletNode = class {
            port = { postMessage: vi.fn() };
            connect = vi.fn();
            disconnect = vi.fn();
        };
        (global as any).SharedArrayBuffer = class extends ArrayBuffer {};

        deps = {
            context: ctx as any,
            masterGainNode: ctx.createGain() as any,
            getBusGainNode: vi.fn(),
            getTrackGainNode: vi.fn(),
            getSendsForTrack: vi.fn().mockReturnValue([]),
            pendingDevicePromises: new Set(),
            readinessDiagnostics: createDeviceReadinessDiagnostics(),
            collaborators: makeEngineCollaborators(),
        };
        vi.clearAllMocks();
        setPluginParameter.mockResolvedValue(undefined);
        setPluginBypass.mockResolvedValue(undefined);
    });

    it('should create and wire up nodes correctly on initialization', () => {
        const track = new TrackNode('track-1', deps);

        expect(track.trackId).toBe('track-1');
        expect(track.strip.muted).toBe(false);

        // Initial wiring check (simplified)
        // gainNode -> preFaderTap -> faderNode -> vcaGainNode -> postFaderGain -> panNode -> meterNode -> analyserNode -> carrierGate -> masterGain
        expect(track.strip.gainNode.connect).toHaveBeenCalledWith(track.strip.preFaderTap);
        expect(track.strip.preFaderTap.connect).toHaveBeenCalledWith(track.strip.faderNode);
        expect(track.strip.faderNode.connect).toHaveBeenCalledWith(track.strip.vcaGainNode);
        expect(track.strip.vcaGainNode.connect).toHaveBeenCalledWith(track.strip.postFaderGain);
        expect(track.strip.postFaderGain.connect).toHaveBeenCalledWith(track.strip.panNode);
        const meterNode = track.strip.meterNode;
        if (!meterNode) {
            throw new Error('expected the track meter node to be created');
        }
        expect(track.strip.panNode.connect).toHaveBeenCalledWith(meterNode);
        expect(meterNode.connect).toHaveBeenCalledWith(track.strip.analyserNode);
        // The destination hangs off the carrier gate, not off the analyser: the
        // analyser has to keep metering a track the native engine is carrying.
        expect(track.strip.analyserNode.connect).toHaveBeenCalledWith(track.strip.carrierGate);
        expect(track.strip.carrierGate.connect).toHaveBeenCalledWith(deps.masterGainNode);
        expect(track.strip.analyserNode.connect).not.toHaveBeenCalledWith(deps.masterGainNode);
        expect(track.strip.preFaderTap.connect).toHaveBeenCalledWith(track.strip.preFaderSendGate);
    });
```

The outer describe and its remaining cases continue beyond this excerpt. The SAB branch wires
`panNode` through `meterNode` to `analyserNode`. The no-SAB fallback is
asserted separately in a nested describe that shares `deps`; its own setup is elided:

```text
        it('getPeakLevel reads per-channel analyser peaks when SAB is unavailable', () => {
            // Construct without SAB: temporarily remove SharedArrayBuffer.
            const savedSAB = (global as { SharedArrayBuffer?: unknown }).SharedArrayBuffer;
            delete (global as { SharedArrayBuffer?: unknown }).SharedArrayBuffer;
            try {
                const noSabTrack = new TrackNode('t-nosab', deps);
                expect(noSabTrack.strip.meterNode).toBeNull();
                // Creation order: the strip analyser, then the two fallback
                // channel analysers.
                const [, leftAnalyser, rightAnalyser] = ctx.createAnalyser.mock.results.map((result) => result.value);
                // Feed deterministic per-channel time-domain data.
                leftAnalyser.getFloatTimeDomainData.mockImplementation((arr: Float32Array) => {
                    arr[0] = 0.25;
                    arr[1] = -0.8;
                });
                rightAnalyser.getFloatTimeDomainData.mockImplementation((arr: Float32Array) => {
                    arr[0] = 0.4;
                });
                // The louder channel's peak, not the average of the two.
                expect(noSabTrack.getPeakLevel()).toBeCloseTo(0.8, 6);
            } finally {
                (global as { SharedArrayBuffer?: unknown }).SharedArrayBuffer = savedSAB;
            }
        });
```

---

## 7. Patterns

### 7.1 Dummy factories

Each module owns factories for its domain models in `__tests__/`. Factories accept a partial override and return a full, plausible instance. The Arrangement module's own [TrackDummy.ts](../src/modules/Arrangement/__tests__/TrackDummy.ts) is:

```typescript
import { type Track } from '../models/Track';

export const TrackDummy = {
    create: (overrides?: Partial<Track>): Track => ({
        id: 'track-1',
        name: 'Track 1',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [],
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
        ...overrides,
    }),
};
```

Default values are fixed and deterministic, with `'track-1'` as the default id; pass an override for a
distinct instance. Keep test data reproducible and never draw ids from `Math.random`.

### 7.2 EventBus spying

For injectables that depend on the event bus, build a local spy per test — no shared module-level mock is needed:

```typescript
const eventBus = spy<{
    emit: (event: string, payload: unknown) => Promise<void>;
    on: (event: string, handler: Function) => () => void;
}>();
injectDependencies(subjectUnderTest, { eventBus /* other deps */ });
```

The spy gives you typed `eventBus.emit` and `eventBus.on` as `Mock`s directly. Retrieve registered handlers via `eventBus.on.mock.calls[n][1]` and invoke them to test subscriber behaviour (see §6.8).

Alternatively, use `createEventBus()` from `#/infra/events/createEventBus` for a focused EventBus contract or subscriber test, paired with `recordEvents()` from `#/infra/events/testing/recordEvents` to capture emitted events.

Subjects that need collaborators must be wrapped with `inject()` so tests can supply mocks via `injectDependencies()` (§5).

### 7.3 DI container and `injectDependencies()`

For injectables, use `injectDependencies()` (§5). It:

1. Calls `Container.clear()` to reset container-backed state used by the DI layer.
2. Validates that every key in the subject’s `inject()` dependency map has a matching mock.
3. Registers each mock in the internal `testOverrides` map keyed by the **original** dependency reference (the same object identity the injectable uses in its map).
4. Returns the subject for chaining.

Do not hand-manage `Container` in tests when testing `inject()`-wrapped functions — `injectDependencies()` is the single supported path.

If you must test code that resolves a **class token** via `Container.get()` (e.g. infra unit tests), use `Container.clear()` in `afterEach` and `Container.register()` / `Container.set()` as appropriate for that isolated test file — see `src/infra/di/__tests__/Container.spec.ts`.

### 7.4 AudioContext mock

The cross-module helper is [audioContext.mock.ts](../src/helpers/__tests__/audioContext.mock.ts). It
is a typed fixture rather than a two-node stub. It exports:

- `createMockAudioContext()`, returning a `MockAudioContext` with spied node factories, event-target
  methods, listener `AudioParam`s, playback statistics, `baseLatency`/`outputLatency` and an
  `audioWorklet.addModule` stub. Its nodes record `connect`/`disconnect` calls and track
  `connectedTo`/`disconnectedFrom`.
- `createMockAudioNode(kind)` for the supported node kinds (gain, stereo panner, analyser, biquad
  filter, buffer source, audio worklet, compressor, convolver, oscillator, delay, constant source,
  channel splitter, channel merger and destination).
- `asAudioNode()` and `asBaseAudioContext()` for passing the fixture through production seams that
  expect the real DOM types.
- `MockAudioBuffer`, the `AudioBuffer` implementation returned by `createBuffer` and
  `decodeAudioData`.

Extend this helper when a new node type is needed rather than writing a parallel mock. It is a test
helper, not a Web Audio polyfill.

### 7.5 Storage mocks

`createStore` accepts a `storage` option. Tests that need an isolated store should pass `createMemoryStorage()` (or the project’s memory storage helper) rather than inventing a mock class.

If a module’s store is a module-level singleton (e.g. `export const trackStore = createStore(...)`), tests may:

1. Mock the subscription seam and the store module (as in §6.9), or
2. Call a reset helper exposed alongside the store that swaps its backing storage, or
3. Use the real store with explicit per-test setup and cleanup when its behavior is part of the claim.

Prefer (1) for isolated mapping tests. Never let singleton state leak between cases.

### 7.6 Desktop runtime availability

Repositories that check `isDesktopRuntime()` before invoking a command need that check mocked:

```typescript
vi.mock('#/utils/desktopRuntime', () => ({
    isDesktopRuntime: vi.fn(() => true),
}));
```

Test both branches: the desktop path (mock `desktopInvoke`) and the browser-only fallback path.

---

## 8. Rust testing

Rust unit tests live alongside source in `#[cfg(test)]` modules, per standard Rust convention.

Real example: `crates/daw-dsp/src/grinder/engine.rs` has a `#[cfg(test)] mod tests` that builds a
`GrinderEngine`, drives a generated 220 Hz sine through `process_block`, and asserts on output
levels — for example average absolute output for the clean, crunch and lead channels, and silence
checks across power-tube types.

### Pattern: DSP signal-in / signal-out

```rust
#[cfg(test)]
mod tests {
    use super::*;

    fn process_sine(engine: &mut YourEngine, frequency: f32, samples: usize) -> Vec<f32> {
        let mut left = vec![0.0_f32; samples];
        let mut right = vec![0.0_f32; samples];
        for n in 0..samples {
            let phase = (n as f32 * 2.0 * std::f32::consts::PI * frequency) / 48_000.0;
            let sample = phase.sin() * 0.5;
            left[n] = sample;
            right[n] = sample;
        }
        engine.process_block(&mut left, &mut right);
        left
    }

    #[test]
    fn should_pass_signal_through_at_unity_gain() {
        let mut engine = YourEngine::new(48_000.0);
        engine.set_param("gain", 1.0);
        let output = process_sine(&mut engine, 220.0, 4096);
        let rms: f32 = (output.iter().map(|s| s * s).sum::<f32>() / output.len() as f32).sqrt();
        assert!((rms - 0.354).abs() < 0.01); // sine @ 0.5 amplitude → RMS ≈ 0.354
    }
}
```

### Native command tests

Command bodies in `crates/sourdaw-native/src/commands/` carry in-crate `#[cfg(test)]` coverage. Add command tests beside the Rust module they exercise; test the body directly rather than routing through the desktop shell's IPC.

### Hosted effect WAV export

The [hosted effect export spec](../src/modules/AudioRendering/presentations/views/__tests__/hostedEffectExportSamples.integration.spec.tsx)
requires macOS with a 44.1 or 48 kHz default audio output. Run it explicitly from the checkout you want
to verify. It scans the harness CLAP effect in a disposable native profile and drives the mixdown
dialog. The picker supplies a temporary destination and the native export transaction commits the
WAV. The spec reads those file bytes and checks the stereo taps, the gain change, and the echo past
the clip end against static-gain and zero-tail exports.

Choose an artifact directory outside the checkout on its drive. With dependencies installed, run:

```bash
export SOURDAW_HOSTED_EFFECT_EXPORT_ARTIFACTS=/absolute/path/to/hosted-effect-export
export SOURDAW_HOSTED_EFFECT_EXPORT_FIXTURES="$SOURDAW_HOSTED_EFFECT_EXPORT_ARTIFACTS/target/debug"
mkdir -p "$SOURDAW_HOSTED_EFFECT_EXPORT_ARTIFACTS"

pnpm guard --profile broad --show-output -- cargo build \
    --package sourdaw-native --lib --features napi-addon --package sourdaw-harness-fx \
    --target-dir "$SOURDAW_HOSTED_EFFECT_EXPORT_ARTIFACTS/target"
pnpm guard --profile focused --show-output -- cargo build \
    --package sourdaw-native --bin sourdaw-plugin-scan-helper \
    --target-dir "$SOURDAW_HOSTED_EFFECT_EXPORT_ARTIFACTS/target"
cp "$SOURDAW_HOSTED_EFFECT_EXPORT_FIXTURES/libsourdaw_native.dylib" \
    "$SOURDAW_HOSTED_EFFECT_EXPORT_FIXTURES/sourdaw-native.node"

pnpm guard --profile focused --show-output -- pnpm test:run \
    src/modules/AudioRendering/presentations/views/__tests__/hostedEffectExportSamples.integration.spec.tsx
```

The default unit run skips this hardware-dependent case. The focused run requires the configured
binaries and fails if the render cannot use the native engine. It copies the three verified WAVs to
the artifact directory. Auto-detect displays the plugin's reported tail, and the dialog's two-second
minimum determines the Auto WAV length for this fixture.

### Listening tests

Rendered and played audio is judged through measurements and spectrogram images, not by ear. Capture
with `pnpm listen:run <scenario.json...> --out <dir outside the checkout>` (macOS, BlackHole 2ch, an
unpackaged lane build; one live run at a time host-wide). Analyze a WAV with
`pnpm listen <wav> --out <dir>`. The [listening-tests skill](../.agents/skills/listening-tests/SKILL.md)
holds the scenario format, safety invariants, expectation rules and the defect-versus-owner-audition line.
Live runs are not CI-collectable.

### Hosted browser quantum measurements

Changes to the browser quantum harness, its measured DSP closure, or the committed WASM it loads trigger
`quantum-measurements.yml`. The workflow measures the complete reference project on a standard Ubuntu runner,
checks the resulting JSON and Markdown against the checked-out pull-request head, and returns a one-day artifact
containing those two data files, the raw log, and a receipt bound to the repository, pull request, head, run, and
attempt. It never commits measurement data.

Treat the returned artifact as a candidate, not repository evidence. Before installing its JSON and Markdown,
independently obtain the workflow run and artifact metadata, verify the receipt identity and file hashes, and
compare the recorded source revision, source digests, and full device population with the clean consumer head.
Failed runs produce no qualified artifact; their Actions log is diagnostic evidence and must not be retried
unchanged into a passing record.

---

## 9. Running tests

Name exact affected test files or a filtered Rust test.
Shared code alone never justifies widening the run. Never verify in watch mode.
Start a server only when needed. Use at most two test workers and one for Playwright.
Wrap tests, Playwright, Cargo tests, builds, WASM generation and measurements with the guard.
Local browser, build and measurement diagnostics require an explicit targeted debugging need.
[Required artifact generation](../.agents/skills/delivery-orchestration/references/delivery-checks.md#generated-artifacts-before-publication)
is scoped to affected packages.

### Install and recover

Without `node_modules`, pnpm can fail with `ERR_PNPM_VERIFY_DEPS_BEFORE_RUN`
before the guard starts. In a fresh or pruned lane, run the guard directly.

```sh
node scripts/resourceGuard.ts --profile focused -- pnpm install --offline --frozen-lockfile
```

If the store lacks a package, omit only `--offline`. A timeout, RSS kill or failed
memory monitor stops guarded work in that lane. A failure receipt blocks further
runs until a relevant commit lands or `pnpm guard:recover` reruns the recorded
command successfully in the lane. If a failed install left a receipt and no
`node_modules`, use `node scripts/resourceGuard.ts --recover` there. The guard
retains the output tail by default. Use `--show-output` for full output.

If a stopped receipt records a `pnpm test:run` test-name filter that selects no
executable tests at the current lane head, rerun the corrected filter under the
same guarded admission from the receipt's lane:

```sh
pnpm guard --recover --replace-test-filter '<corrected filter>'
```

The guard first proves from the lane/package root with Vitest's own collection
(`pnpm exec vitest list <recorded targets> -t <recorded filter>
--no-staticParse --json=<file>`) that the recorded filter selects zero
executable tests at the current head, then runs the corrected `pnpm test:run`
command with the recorded targets, cwd and profile (an explicit `--profile`
overrides the recorded profile). A recorded filter that still selects any
executable test is refused even if the replacement would pass; failures,
zero-test exits and lane/head changes preserve the original receipt. This is
not a clear or delete route.
See [Corrected test-filter recovery](guard-reference.md#corrected-test-filter-recovery)
for the eligible receipt shape and refusal rules.

### Select a check

Use `pnpm format <changed-files>` for explicit file paths. For Rust, restrict
`pnpm cargo:fmt --package <crate>` to the affected package. Inspect its file
scope first and avoid rewriting unrelated files. Limit formatters, codemods and
autofixes to owned files. Run `format:full` only on explicit request.
Use the pinned `pnpm exec ast-grep run` for read-only structural searches.
Rewrite modes are forbidden.

| Command                                                                      | Purpose                                                                                 |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `pnpm test:watch`                                                            | Vitest watch mode for active development                                                |
| `pnpm guard --profile focused -- pnpm test:run <target>`                     | Focused local run; pass the exact changed spec.                                         |
| `pnpm test:coverage`                                                         | Full Vitest coverage run.                                                               |
| `pnpm guard --profile broad -- pnpm test:e2e <spec>`                         | Explicit debugging run of the exact affected specs. A bare command runs the full suite. |
| `pnpm guard --profile focused -- pnpm cargo:test --package <crate> <filter>` | Run affected Rust tests in debug mode                                                   |

Run only checks affected by the changed files. Keep local verification focused on tests and
formatting; run a broader check locally only for an explicit, targeted debugging need. Run
checks sequentially within each lane through `package.json`. Other lanes may validate
concurrently only when the guard admits them.
Wrap compute-heavy runs with
`pnpm guard --profile <focused|broad|extended> [--max-rss-mib <estimate>] [--require-target] -- <command>`.
Estimate peak RAM from the
latest observed guard peak or the nearest command; without an estimate the guard uses the
measured budget it records for known scripts (with a lower focused budget for a single ordinary
Vitest spec file), or the profile ceiling otherwise, and an RSS
kill prints the budget it applied — record a budget above the observed peak in the guard's
`scripts/resourceGuardBudgets.ts`, never in a note. The guard reserves that budget and waits until measured
free RAM covers the new command and the 2 GiB system reserve. It still
enforces timeouts, process cleanup, host pressure, and the command RSS ceiling. Admission waits up to
30 seconds for each continuous validation-lock recovery contention, then fails with the recovery cause.
Never bypass it.

The resource guard's storage and reclamation contract, ownership and recovery records, process
and file-use census, platform limits, disk reserve, explicit recovery proofs and hosted Linux setup
are maintained in the [guard and CI test infrastructure reference](guard-reference.md).

Vitest config is in `vite.config.ts` (`test` and `test.coverage` blocks). Global setup is `src/setupTests.ts`, which loads `@testing-library/jest-dom`. Coverage uses `@vitest/coverage-istanbul`.

When you touch a spec, dummy factory, or model shape mirrored by fixtures, keep fixtures aligned with the real types and never silence errors with `any` or `@ts-expect-error`.

---

## 10. Anti-patterns

Do not:

- **Use a broad integration fixture without an observable reason.** Keep only the cross-module route required for the invariant. Use Playwright when the browser interaction itself matters.
- **Claim rendered audio or latency from an `AudioContext` mock.** The mock from §7.4 proves wiring and calls only; use a rendering or hardware environment for audible output and timing claims.
- **Mock event payloads or `AppError` values.** They are cheap plain objects. Construct them for real.
- **Write React Query tests.** This codebase does not use TanStack Query for core state — state flows through `Store<T>`.
- **Depend on real time.** No `setTimeout` in tests, no real `AudioContext.currentTime`, no real `Date.now()` assertions. Use fake timers (`vi.useFakeTimers()`) or explicit values.
- **Share mutable state between tests.** Every test sets up its own dummies, its own mocks, its own store instances. `beforeEach` resets.
- **Rely on the Container's lazy proxy.** Tests run in strict mode — `Container.get()` throws on missing tokens. Use `injectDependencies` or register your fakes explicitly.
- **Cast spy methods to `Mock`.** If you find yourself writing `(spyObject.method as unknown as Mock).mockReturnValue(...)`, the subject isn't using `spy<T>()`. Rebuild the spy with `spy<T>()` so method types carry `Mock` natively.
- **Forget a mock in `injectDependencies`.** The helper throws if you do — don't disable the check. Every dep gets a mock, even the ones you "don't care about" (use `spy<T>()` with no overrides for those).
- **Snapshot-test dynamic UI.** Snapshots are for stable, literal structure. If a component renders varying content, assert on the content explicitly.
- **Leak mocks across files.** Module-level `vi.mock(...)` is scoped to its spec file — but be disciplined and don't rely on test-file ordering.

## Required pull-request scope and nightly coverage

`Gate` requires scope resolution and validation. The aggregate and
its assertion step always run, including after cancellation, and reject cancelled or unexpectedly
skipped dependencies. Every non-draft pull request runs that full path. A draft fails `Gate`
without running the selected checks, because a skipped required check would pass.

Pull-request CI runs no end-to-end tests. The nightly owns the full E2E train and the Browser AI
WebGPU hardware proof.

The deterministic selector in `scripts/prValidationScope.ts` reads the complete Git diff between
immutable base/head revisions, including both rename paths. It publishes `pr-validation-scope`
with the selected profile and lint plan and the reasons per path. Documentation and known
review tooling take the narrow profiles: a documentation-only pull request runs the standing static
and security jobs; explicitly known review tooling also runs script types, lint, the script unit
suite and review contracts. Application builds and native checks require a product or unclassified
change; Nightly owns the complete application unit suite. Unknown scripts, build configuration and mixed product changes keep
broad coverage. A non-gating `affected-unit` PR job validates the sealed affected-unit plan and
runs only the specs it selects when the outcome is `affected`; `not-applicable` runs none, and
`full` or `error` fails closed without launching a full suite. The plan and execution steps carry
step-level `continue-on-error`, so those outcomes and selected-test failures remain visible as
failed steps and error annotations without making the non-gating job check fail. The upload step
remains blocking, so a missing sealed plan artifact is a real failure. A change that touches only
`tests/e2e/**` or `playwright.config.ts` still runs lint
and boundaries. A forced full validation run and the nightly retain their full scope. An AI judgment
cannot waive deterministic coverage. Missing selected files and malformed plans fail.
Pull requests run no CodeQL analysis and get no per-pull-request introduced-alert comparison: the
Nightly security-extended CodeQL job is the only CodeQL producer, so its findings are detected after
merge. The PR secret scan and dependency review remain in required validation.

### Required PR lint

The lint job reads the plan for the tested GitHub merge commit and checks it against its own
checkout. It can record that the JavaScript and TypeScript lint engines are skipped for deltas
confined to regular Rust files under crate source or test directories, and for a change that passes
the body-eligibility proof (up to 20 existing regular files) it runs all lint engines on the exact
changed files. The
[body-eligibility proof](guard-reference.md#required-pr-lint-body-eligibility-proof) is in the
reference.

Structural edits, unrecognized file paths, lint configuration and ledger changes, and unavailable
or unrecognized lint plans take the full lint route. Nightly always runs full lint.

### Nightly unit coverage

The isolated Nightly unit shards run the existing test suite with Istanbul coverage, in the
measured 8-shard configuration. Istanbul instruments production sources selectively so test
helpers, dependencies and compiler tooling run without coverage instrumentation. Each shard uploads
one coverage packet. The `unit-coverage` aggregate job requires exactly one report from each shard
for the current run attempt and tested revision, merges them into one production report and gates
web deployment and the nightly failure report on its result. The unit coverage artifact contains
the HTML report, exact covered/total counts, the uncovered changed file and line list in `gate.json`,
and shard wall-clock durations. Pull requests run no application unit matrix and no unit coverage
job; `tooling-unit` remains, and the non-gating `affected-unit` job is not in Gate. A passing
selected run makes no full-suite or coverage claim; Nightly remains the complete suite and
coverage authority.

Shard sequencing, measured durations and the coverage-shard delta proof are in the
[reference](guard-reference.md#nightly-unit-coverage-shard-sequencing).

Coverage applies to production TypeScript and TSX under `src/`. It excludes declarations, test
specs and test helpers, the test setup and the app bootstrap entry point. The coverage configuration
includes files the shards never import. The tested revision must cover at least 90% of changed
executable lines, counted once each using Istanbul statement-start line coverage. The
[reference](guard-reference.md#coverage-base-and-istanbul-omission-proof) covers the main-commit
base and the Istanbul-omission proof.

The overall floors for lines, statements, branches and functions live in
`scripts/unitCoverageFloors.json`. They are measured from the merged report, in hundredths of
a percentage point rounded down. The gate compares exact counts to these floors and rejects
any proposed decrease against the tested base. The initial floors come from the hosted unit
suite's measured baseline. To raise them, review `measured-floors.json` in the unit coverage
artifact and commit the desired increases. A successful change must meet the proposed floors
as well as the changed-line minimum.

The native render-invariance suite is nightly-only: its `render_invariance_*` cases are `#[ignore]`d, so
pull-request CI reports them ignored and spends nothing on them. See the
[reference](guard-reference.md#render-invariance-suite) for what it proves and where it runs.

The export conformance suites
(`src/modules/AudioRendering/useCases/audioExport/__tests__/exportConformance.*.spec.ts`) are
nightly-only. They sit behind `describe.runIf(process.env.SOURDAW_EXPORT_CONFORMANCE === '1')` and
load their product imports dynamically inside that gate, so Nightly's unit shards collect and skip
them. The nightly `static` job runs them in its `Export conformance` step. Run them locally with:

```sh
SOURDAW_EXPORT_CONFORMANCE=1 node scripts/resourceGuard.ts --profile focused -- pnpm test:run src/modules/AudioRendering/useCases/audioExport/__tests__/exportConformance
```

They prove dither, sample-rate conversion, Vorbis and MP3 alignment, exact length and gapless
loops, loudness normalisation on the written file, and headers, channel layout and length.
