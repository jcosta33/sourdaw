# Testing

TypeScript tests use **Vitest** and live under **`__tests__/`** folders (see §3). Choose the smallest test boundary that observes the behavior at risk.

---

## 1. Philosophy

- **Unit tests by default.** A pure transform needs input/output assertions with no collaborators. When the failure depends on a boundary, keep the real collaborators needed to observe it, including cross-module action routing, Automerge authority, history, or store projection. Double external seams such as hardware, OS I/O, and hosted services. Use the narrowest real path that would fail if the invariant broke.
- **Observe the outcome.** Assert both the promised result and ownership or non-effects when they matter: an earlier revision must not overwrite a newer one, a late async completion must not revive retired state, and grouped undo must preserve unrelated edits. Control completion explicitly and await the resulting observable; do not rely on fixed microtask counts. For combinatorial invariants, use reproducible seeded property cases and retain a failing seed.
- **Unit-first.** Playwright E2E lives under `tests/e2e/`. Run only affected specs with `pnpm guard --profile broad -- pnpm test:e2e <spec>`. Prefer Vitest for behavior observable below the browser; use an environment that actually renders audio, uses hardware, or hosts the full UI when that is the claim.
- **E2E files take `test` and `expect` from `tests/e2e/e2eTest.ts`.** That module is the one place a per-test fixture reaches every test, so importing them from `@playwright/test` bypasses it; `scripts/__tests__/e2eSharedTestFixture.spec.ts` enforces the import. Type-only names still come from `@playwright/test`.
- **Ad-hoc live-UI probes.** Keep one-off scripts and screenshots in the artifact workspace outside the checkout. Follow the lane setup and guarded execution steps in the [Playwright UI bridge skill](../.agents/skills/playwright-ui-bridge/SKILL.md).
- **Production browser lint admission remains open.** `tests/production-e2e/` is covered by `tests/tsconfig.json` and its Playwright config, but the full Oxlint and ESLint targets and the ESLint browser override admit only `tests/e2e/`. Bring the production suite into both lint paths in a separate change.
- **Browser specs run against the dev server in every workflow.** The nightly shards and local runs use the dev server throughout. The harness keeps an opt-in built mode (`SOURDAW_SHARED_E2E_BUILD` with `E2E_SPECS`, serving `vite build --mode e2e` through `vite preview`) that no workflow currently enables. A build serves no `/src/...` module URLs, so any file that loads one at runtime (itself, through a helper, or through an HTML probe) is listed in `tests/e2e/devServerOnlySpecs.ts`. `scripts/__tests__/e2eDevServerOnlySpecs.spec.ts` fails when a file loads a `/src/...` URL without being listed, or stays listed after it stops.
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
│   ├── ClipDummy.ts
│   └── eventBus.mock.ts           # module-local mock (if needed)
├── useCases/
│   ├── __tests__/
│   │   ├── addTrack.spec.ts
│   │   └── removeTrack.spec.ts
│   ├── addTrack.ts
│   └── removeTrack.ts
├── repositories/
│   ├── __tests__/
│   │   └── trackTemplate.spec.ts
│   └── trackTemplate.ts
├── transformers/
│   ├── __tests__/
│   │   └── automationTransformers.spec.ts
│   └── automationTransformers.ts
└── presentations/
    └── hooks/
        ├── __tests__/
        │   └── useTracks.spec.ts
        ├── useTracks.ts
        └── useMoveClip.ts
```

Nested UI folders follow the same pattern (e.g. `presentations/views/Mixer/__tests__/SendsSection.spec.tsx` next to `Mixer/SendsSection.tsx`).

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

A `vi.mock` of another module's contract barrel (`useCases`, `stores`, `events`, `presentations/views`) whose factory lists every export by hand goes stale silently. Anything added to that barrel later resolves to `undefined` in this spec. For a view that means React throws on render, so **every** test in the mocking file reds — in a module the author's diff never touched. That is not hypothetical: adding `MissingMediaPanel` to `Project/presentations/views` took out all 13 tests in `WorkspaceShell/…/TransportBar.spec.tsx`.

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

`pnpm test:barrel-mocks` enforces this for `presentations/views`, `stores`, `events`, and `useCases` barrels: it walks each spec's module graph and fails when a non-spread factory omits a name that graph imports. No spec mocks an `events` contract barrel today — that kind is gated pre-emptively, not because it has been observed clean, so the tree's first `events` mock is caught by this gate the moment it goes stale rather than needing a later change to start checking it. Its focused guard spec covers the checker. The failure names the spec, barrel, missing export, and consuming module, then prints the three remedies, including a reasoned `exemptions` row in `scripts/checkBarrelMockCoverage.ts` — that row mutes only the export names it lists, not the whole (spec, barrel) pair, so a name outside the list still violates. `--all` is the same scan as the default gate now that every contract barrel kind is enforced. Background: PR #1572, issue #1393, #2364.

### Canonical test shape for an injectable

```typescript
// Pattern for Arrangement/useCases/publishTrackRemoved.ts:
// inject only ArrangementEventBus; thin repos stay static imports (often vi.mock'd).
import { describe, it, expect, vi } from 'vitest';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { publishTrackRemoved } from '../publishTrackRemoved';

describe('publishTrackRemoved', () => {
    it('should emit track.removed with the removed track id', async () => {
        const eventBus = { emit: vi.fn().mockResolvedValue(undefined) };
        injectDependencies(publishTrackRemoved, { eventBus });

        await publishTrackRemoved({ trackId: 'track-1' });

        expect(eventBus.emit).toHaveBeenCalledWith('track.removed', { trackId: 'track-1' });
    });
});
```

Notes on this shape:

- `injectDependencies` mocks **only** the inject map keys (here `eventBus`). Static repo imports are mocked with `vi.mock` when needed.

---

## 6. How to test each layer

Every example below uses a real file from the codebase as its subject.

### 6.1 Use cases

Subject: `src/modules/Arrangement/useCases/addTrack.ts` — wrapped with `inject()`, reads a repo, writes the repo, emits an event.

Use the canonical shape from §5: `spy<T>()` + `injectDependencies()` for dependencies in the inject map. Do not `vi.mock()` an injected dependency; static repository imports may use the module mock shown above.

Use the canonical shape from §5 (and the real `useCases/__tests__/addTrack.spec.ts` in Arrangement). Do not invent `TrackRepo` / `Logger` inject deps that the subject does not declare.

### 6.2 Repositories — desktop IPC

Subject: `src/modules/CrdtDocument/repositories/nativeCrdtPersistence/nativeCreateProject.ts` — wraps the module's `invokeCommand` adapter.

Mock `invokeCommand` at the repository-folder boundary. Its own repository test covers the `desktopInvoke` call.

```typescript
// src/modules/CrdtDocument/repositories/nativeCrdtPersistence/__tests__/nativeCrdtPersistence.spec.ts
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { invokeCommand } from '../invokeCommand';
import { nativeCreateProject } from '../nativeCreateProject';

vi.mock('../invokeCommand', () => ({
    invokeCommand: vi.fn(),
}));

describe('nativeCreateProject', () => {
    beforeEach(() => {
        vi.resetAllMocks();
    });

    it('should invoke collab_create_project with the given name and sample rate', async () => {
        vi.mocked(invokeCommand).mockResolvedValue(true);

        const result = await nativeCreateProject('My Project', 48000);

        expect(invokeCommand).toHaveBeenCalledWith('collab_create_project', {
            name: 'My Project',
            sampleRate: 48000,
        });
        expect(result).toBe(true);
    });

    it('should return false when the native layer returns null', async () => {
        vi.mocked(invokeCommand).mockResolvedValue(null);

        const result = await nativeCreateProject('My Project', 48000);

        expect(result).toBe(false);
    });
});
```

If the repository checks `isDesktopRuntime()` and short-circuits outside the desktop shell, also mock that helper (`#/utils/desktopRuntime`) and test both branches.

### 6.3 Repositories — Web Audio

Web Audio code is built on `AudioContext` and its node types. We provide a mock `AudioContext` factory (see §7.4) and assert on node wiring and parameter calls.

```typescript
// src/modules/AudioEngine/repositories/__tests__/createWebAudioEngine.spec.ts
import { describe, it, expect, vi } from 'vitest';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { createWebAudioEngine } from '../createWebAudioEngine';

describe('createWebAudioEngine', () => {
    it('should connect the master gain node through the analyser to the destination', () => {
        const ctx = createMockAudioContext();
        // inject the mock context via whatever seam the repository exposes
        const engine = createWebAudioEngine({ context: ctx });

        expect(engine.masterGainNode.connect).toHaveBeenCalledWith(engine.masterAnalyser);
        expect(engine.masterAnalyser.connect).toHaveBeenCalledWith(ctx.destination);
    });
});
```

### 6.4 Repositories — storage-backed

For repositories that read/write through a `Store<T>`, swap the backing storage for `MemoryStorage` in the test. Do not mock `Store` itself — the class is small and well-tested in isolation (§6.7).

```typescript
// src/modules/Arrangement/repositories/__tests__/trackTemplate.spec.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { loadTrackTemplates, saveTrackTemplates } from '../trackTemplate';

describe('trackTemplate repository', () => {
    beforeEach(() => {
        // the repository uses LocalStorageStorage under the hood — for a true unit
        // test, inject a MemoryStorage via module refactor, or mock LocalStorageStorage
        localStorage.clear();
    });

    it('should return an empty array when nothing is saved', () => {
        expect(loadTrackTemplates()).toEqual([]);
    });

    it('should persist and retrieve templates', () => {
        const templates = [{ id: 't1', name: 'Drums' }];
        saveTrackTemplates(templates);
        expect(loadTrackTemplates()).toEqual(templates);
    });
});
```

If the repository is not designed to accept its storage by injection, that is a refactor to request, not a reason to write a worse test. Prefer injecting `MemoryStorage` at construction time.

### 6.5 Transformers

Subject: `src/modules/Arrangement/transformers/automationTransformers.ts` — pure math.

```typescript
// src/modules/Arrangement/transformers/__tests__/automationTransformers.spec.ts
import { describe, it, expect } from 'vitest';
import { interpolateAutomationValue, generateShapePoints } from '../automationTransformers';

describe('interpolateAutomationValue', () => {
    it('should return the endpoint value when the requested beat equals p2.beat', () => {
        const p1 = { beat: 0, value: 0 };
        const p2 = { beat: 4, value: 1 };
        expect(interpolateAutomationValue(p1, p2, 4)).toBe(1);
    });

    it('should linearly interpolate halfway between two points', () => {
        const p1 = { beat: 0, value: 0 };
        const p2 = { beat: 4, value: 1 };
        expect(interpolateAutomationValue(p1, p2, 2)).toBeCloseTo(0.5);
    });
});

describe('generateShapePoints', () => {
    it('should build a two-point ramp for sawtooth-up between min and max', () => {
        expect(generateShapePoints('sawtooth-up', 0, 4, 0, 1)).toEqual([
            { beat: 0, value: 0, curve: 'linear', tension: 0 },
            { beat: 4, value: 1, curve: 'linear', tension: 0 },
        ]);
    });
});
```

No mocks. No `beforeEach`. Input in, output out.

### 6.6 Validators and services

Treat exactly like transformers — pure functions, no mocks, input/output assertions. One file per validator, one `describe` per exported function.

### 6.7 Stores (`#/infra/store`)

Subject: `createStore` / `useStore` under `src/infra/store/`.

Test the observable contract against the real factory: initial snapshot, `set`, subscribe/unsubscribe (and storage adapters if used). Prefer existing tests under `src/infra/store/` as the pattern source over inventing a parallel `Store` class path.

### 6.8 Event subscribers

Files that wire a domain handler via `eventBus.on(...)`. For a focused subscriber test, use `createEventBus()` from `#/infra/events/createEventBus` to create a real bus, wire one subscriber, then emit events and assert on its side effects. Do not cross product-module boundaries.

```typescript
// src/modules/Toaster/useCases/__tests__/toasterSubscriber.spec.ts
import { describe, it, expect, vi } from 'vitest';
import { createEventBus } from '#/infra/events/createEventBus';
import type { AppEvents } from '#/app/registerDependencies';

describe('initToasterSubscribers', () => {
    it('should hydrate Toaster controls when audioDevice.loaded fires', async () => {
        const bus = createEventBus<AppEvents>();
        // wire up the subscriber with the test bus
        const unsubscribe = initToasterSubscribers(bus);

        await bus.emit('audioDevice.loaded', { deviceId: 'dev-1', deviceType: 'toaster' });

        // assert on the side effects (store updates, param calls, etc.)
        // ...

        unsubscribe();
    });
});
```

For unit-style tests using spies, build a spy with `on` and `emit` methods and inject it:

```typescript
import { spy } from '#/infra/di/testing/spy';

const eventBus = spy<{ on: (event: string, handler: Function) => () => void }>();
// retrieve the registered handler from spy mock calls
const handler = eventBus.on.mock.calls[0][1];
handler({ deviceId: 'dev-1', deviceType: 'toaster' });
```

### 6.9 Presentation hooks

Subject: `src/modules/Arrangement/presentations/hooks/useTracks.ts` — thin wrapper over `useStore` reading `trackStore`.

For this hook's isolated mapping test, mock the store. Use `@testing-library/react`'s `renderHook`. When subscription, projection, or action-to-view behavior is the obligation, use the real store and reset it between tests.

```typescript
// src/modules/Arrangement/presentations/hooks/__tests__/useTracks.spec.ts
import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useTracks } from '../useTracks';
import { trackStore } from '../../../stores/trackStore';
import { TrackDummy } from '../../../__tests__/TrackDummy';

vi.mock('../../../stores/trackStore', () => ({
    trackStore: {
        value: null,
        subscribe: vi.fn(() => () => {}),
    },
}));

describe('useTracks', () => {
    it('should return the default empty state when the store value is null', () => {
        vi.mocked(trackStore).value = null;

        const { result } = renderHook(() => useTracks());

        expect(result.current).toEqual({ tracks: [], selectedTrackId: null });
    });

    it('should return the stored tracks and selectedTrackId', () => {
        const track = TrackDummy.create();
        vi.mocked(trackStore).value = { tracks: [track], selectedTrackId: track.id };

        const { result } = renderHook(() => useTracks());

        expect(result.current.tracks).toEqual([track]);
        expect(result.current.selectedTrackId).toBe(track.id);
    });
});
```

### 6.10 Presentation components and views

Use `@testing-library/react` from the user's perspective.

- **Leaf components** should not import useCases or business stores — pass props/callbacks from a **view/hook**, and test that surface (or pass mocked callbacks into the component).
- **Views/hooks** may call use cases; mock them for presentation-only assertions, or keep the action and store path real when the user-visible interaction is the assertion.

```typescript
// Prefer testing a view that owns the use-case call, or a component that receives onAddTrack:
// src/modules/Arrangement/presentations/components/__tests__/AddTrackButton.spec.tsx
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { AddTrackButton } from '../AddTrackButton';

describe('AddTrackButton', () => {
    it('should call the provided callback when clicked', () => {
        const onAddTrack = vi.fn();
        render(<AddTrackButton kind="audio" onAddTrack={onAddTrack} />);
        fireEvent.click(screen.getByRole('button', { name: /add audio track/i }));
        expect(onAddTrack).toHaveBeenCalled();
    });
});
```

### 6.11 Engine classes

Subject: `src/modules/AudioEngine/engine/TrackNode.ts` — constructs an audio graph from an `AudioContext`.

Pass a mock `AudioContext` (see §7.4) via the constructor `deps`. Assert on the node connections and parameter calls — these are the only observable outputs of the class until the audio thread runs.

Assert a parameter call's time only when the claim is timing, and then assert the frame it lands on, never the raw `ctx.currentTime` (see `.agents/skills/test-design/SKILL.md` rule 8). The clamp case below claims the value, so its time argument is `expect.any(Number)`.

```typescript
// src/modules/AudioEngine/engine/__tests__/TrackNode.spec.ts
import { describe, it, expect } from 'vitest';
import { TrackNode } from '../TrackNode';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { FADER_MAX_GAIN } from '#/utils/audioLevelLaw';

describe('TrackNode', () => {
    it('should wire gain → preFaderTap → fader → pan → analyser in order', () => {
        const ctx = createMockAudioContext();
        const node = new TrackNode('track-1', { context: ctx });

        expect(node.strip.gainNode.connect).toHaveBeenCalledWith(node.strip.preFaderTap);
        expect(node.strip.preFaderTap.connect).toHaveBeenCalledWith(node.strip.faderNode);
        expect(node.strip.faderNode.connect).toHaveBeenCalledWith(node.strip.panNode);
        expect(node.strip.panNode.connect).toHaveBeenCalledWith(node.strip.analyserNode);
    });

    it('should clamp gain to [0, FADER_MAX_GAIN] when setGain is called with out-of-range input', () => {
        const ctx = createMockAudioContext();
        const node = new TrackNode('track-1', { context: ctx });

        node.setGain(3);
        expect(node.strip.faderNode.gain.setTargetAtTime).toHaveBeenCalledWith(
            FADER_MAX_GAIN,
            expect.any(Number),
            0.01
        );

        node.setGain(-0.2);
        expect(node.strip.faderNode.gain.setTargetAtTime).toHaveBeenCalledWith(0, expect.any(Number), 0.01);
    });
});
```

---

## 7. Patterns

### 7.1 Dummy factories

Each module owns factories for its domain models in `__tests__/`. Factories accept a partial override and return a full, plausible instance.

```typescript
// src/modules/Arrangement/__tests__/TrackDummy.ts
import type { Track } from '../models/Track';

let counter = 0;

export const TrackDummy = {
    create: (overrides?: Partial<Track>): Track => ({
        id: `track-${++counter}`,
        name: 'Test Track',
        kind: 'audio',
        color: '#ff0000',
        createdAt: new Date('2024-01-01T00:00:00Z'),
        ...overrides,
    }),
};

export const TracksDummy = {
    create: ({ length }: { length: number }): Track[] =>
        Array.from({ length }, (_, i) => TrackDummy.create({ id: `track-${i + 1}` })),
};
```

Use a deterministic counter for IDs, not `Math.random`. Tests should be reproducible.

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

Cross-module helper in `src/helpers/__tests__/audioContext.mock.ts`. It builds a fake `AudioContext` whose nodes expose spied `connect`/`disconnect` methods and typed `AudioParam` stubs.

```typescript
// src/helpers/__tests__/audioContext.mock.ts
import { vi } from 'vitest';

const createAudioParam = () => ({
    value: 0,
    setValueAtTime: vi.fn(),
    setTargetAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    cancelScheduledValues: vi.fn(),
});

const createNode = (extra: Record<string, unknown> = {}) => ({
    connect: vi.fn(function (this: unknown, target: unknown) {
        return target;
    }),
    disconnect: vi.fn(),
    ...extra,
});

export function createMockAudioContext() {
    const destination = createNode();
    return {
        currentTime: 0,
        sampleRate: 48000,
        destination,
        createGain: vi.fn(() => createNode({ gain: createAudioParam() })),
        createStereoPanner: vi.fn(() => createNode({ pan: createAudioParam() })),
        createAnalyser: vi.fn(() =>
            createNode({
                frequencyBinCount: 1024,
                getByteTimeDomainData: vi.fn(),
                getFloatFrequencyData: vi.fn(),
            })
        ),
        createBufferSource: vi.fn(() =>
            createNode({
                buffer: null,
                playbackRate: createAudioParam(),
                start: vi.fn(),
                stop: vi.fn(),
            })
        ),
        createBuffer: vi.fn((channels: number, length: number, sampleRate: number) => ({
            numberOfChannels: channels,
            length,
            sampleRate,
            getChannelData: vi.fn(() => new Float32Array(length)),
        })),
        audioWorklet: { addModule: vi.fn().mockResolvedValue(undefined) },
        resume: vi.fn().mockResolvedValue(undefined),
        suspend: vi.fn().mockResolvedValue(undefined),
    };
}
```

Extend this as new node types are needed. Keep it flat and direct — this is a test helper, not a Web Audio polyfill.

### 7.5 Storage mocks

`createStore` accepts a `storage` option. Tests that need an isolated store should pass `createMemoryStorage()` (or the project’s memory storage helper) rather than inventing a mock class.

If a module’s store is a module-level singleton (e.g. `export const trackStore = createStore(...)`), tests may:

1. Mock the whole store module (as in §6.9), or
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

Real example: `crates/daw-dsp/src/grinder/engine.rs` has a `mod tests` that builds a `GrinderEngine`, pushes a generated sine wave through `process_block`, and asserts on the output envelope.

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

Agents judge rendered and played audio through measurements and spectrogram images, not by ear. Capture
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

For agent verification, name exact affected test files or a filtered Rust test.
Shared code alone never justifies widening the run. Never verify in watch mode.
Start a server only when needed. Use at most two test workers and one for Playwright.
Wrap tests, Playwright, Cargo tests, builds, WASM generation and measurements with the guard.
Keep repository-wide checks, coverage and release inventory in CI. Local browser, build
and measurement diagnostics require an explicit targeted debugging need.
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

### Select a check

Use `pnpm format <changed-files>` for explicit file paths. For Rust, restrict
`pnpm cargo:fmt --package <crate>` to the affected package. Inspect its file
scope first and avoid rewriting unrelated files. Limit formatters, codemods and
autofixes to owned files. Run `format:full` only on explicit request.
Use the pinned `pnpm exec ast-grep run` for read-only structural searches.
Rewrite modes are forbidden.

| Command                                                                      | Purpose                                                                                                                               |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm test:watch`                                                            | Vitest watch mode for active development                                                                                              |
| `pnpm guard --profile focused -- pnpm test:run <target>`                     | Focused local run; pass the exact changed spec. Nightly owns the full unit matrix                                                     |
| `pnpm test:coverage`                                                         | Full Vitest coverage run; Nightly owns routine repository-wide coverage validation                                                    |
| `pnpm guard --profile broad -- pnpm test:e2e <spec>`                         | Focused local run of the exact affected specs; PR CI runs no E2E. Bare command runs the full suite and is for explicit debugging only |
| `pnpm guard --profile focused -- pnpm cargo:test --package <crate> <filter>` | Run affected Rust tests in debug mode                                                                                                 |

Run only checks affected by the changed files. Keep local verification focused on tests and
formatting; PR CI owns lint, TypeScript typechecks, module boundaries, barrel-mock coverage,
builds and the hosted Rust suite, and Nightly owns the complete application unit suite and unit
coverage. Use PR CI for those results and Nightly for unit coverage; run a broader check locally
only for an explicit, targeted debugging need. Run checks sequentially
within each lane through `package.json`. Other lanes may validate concurrently only when the guard admits them.
Wrap compute-heavy agent runs with
`pnpm guard --profile <focused|broad|extended> [--max-rss-mib <estimate>] [--require-target] -- <command>`.
Estimate peak RAM from the
latest observed guard peak or the nearest command; without an estimate the guard uses the
measured budget it records for known scripts (with a lower focused budget for a single ordinary
Vitest spec file), or the profile ceiling otherwise, and an RSS
kill prints the budget it applied — record a budget above the observed peak in the guard's
`measuredScriptBudgets`, never in a note. The guard reserves that budget and waits until measured
free RAM covers active unused headroom, the new command, and the 2 GiB system reserve. It still
enforces timeouts, process cleanup, host pressure, and the command RSS ceiling. Admission waits up to
30 seconds for each continuous validation-lock recovery contention, then fails with the recovery cause.
Never bypass it.

After ten minutes waiting for RAM, a request that fits without active reservations can claim a
two-minute advisory priority window to let existing reservations drain. Compatible work can still
start. After expiry, ordinary work gets 30 seconds, then another aged waiter gets 30 seconds before
all may contend. Polling and changing memory prevent a guarantee on total waiting time. The ten-minute
threshold preserves the earlier backfill policy. The windows allow bounded draining and multiple
admission polls.

Each guarded command inherits `TMPDIR`, `TMP`, and `TEMP` before startup, pointing to its own
private directory under `<root>/.agents/artifacts/sourdaw/guard-storage/`, the artifacts root on the
primary checkout's drive (`resolveGuardStorageRoot`). `<root>` is the home directory when home is on
that drive, otherwise the drive's mount point, found by walking up from the primary checkout while
the device number stays the same. Storage stays outside every checkout because editors and indexers
that follow a checkout can open files commands write there, such as a packaged `app.asar`. Before
creating storage, the guard checks its existing ancestors for checkout markers and requires the
nearest existing directory to be on the primary checkout's volume. Automatic reclamation scans the
configured storage root, so directories left in the legacy `.agents/guard-storage/` stay until
removed by hand after their holders exit. Nested guards use separate directories and retain the
shared memory admission registry.
Normal exits, spawn errors, signals, and forced termination release storage only after the entire
tracked process tree is proven stopped. A process that survives forced cleanup is a leak and records
a guard-failure receipt that stops the lane. Stable storage obstructions also fail the run. These
include an unclassified live holder, nonprivate storage, denied or unusable inspection, an unreadable
ownership record, and a release that throws. A later incomplete census cannot clear the first stable
obstruction. The receipt records the census and `pnpm guard --recover` prints it.

When the tree is proven stopped and the census only loses transient evidence, the guard retains the
storage, warns with the path and census reason, and returns the command's status. The transient list
in `areTransientProofReasons` includes missed processes, temporarily incomplete `lsof` catalogs, the
census time bound, and unavailable process lists. On macOS a successful command can also retain
storage without failing when a complete census finds only external file holders. Every holder must
be present before the command starts and keep the same start second on both sides of the file catalog.
That second must be strictly older than the live supervisor.
Tracked process identities, child process groups, session tokens, or command and environment references
still block this outcome. Storage with a live holder stays in place and the guard signals no borrower.

The warning names the actual payload path, including under `.claims/` after a reclaim moved it. Later
guarded starts can reclaim retained storage after its supervisor dies and the census proves it free.
Each start's automatic recovery has a bounded pass window for its candidates, leaves the rest for
later starts, and never reclaims a payload it cannot prove free. The direct and claimed-payload
passes each list and sort their candidate tokens (and the claims pass ensures its root) before
setting their deadline, so O(entries) enumeration and sort is uninterrupted startup work before the
pass window. Startup cost is that O(entries) enumeration and sort plus the pass window plus one
in-flight candidate's proof/rechecks, independently for each pass. It sorts the candidate tokens and
starts after the token recorded in a durable, advisory, non-UUID cursor file under the storage root,
wrapping to the first token at the end; each chosen candidate is persisted to the cursor before its
proof runs, so an interrupted guard keeps the advance. A stored cursor orders work only while its
destination can still be atomically rewritten. With a persistable cursor, sorted-token order and wrap
carry attempts through every candidate across starts. A missing, untrusted or unreplaceable cursor —
including a non-empty directory at the cursor path, or a failed cursor write — falls back to a start
offset drawn from a random source for that pass, so later starts vary in expectation; without a
persistable cursor there is no deterministic every-candidate guarantee, for example under a read-only
root. An empty non-symlink directory at the cursor path is removed only to place the atomic rename;
symlinks are never followed and no other path content is removed. Where no-follow, nonblocking opens
are unavailable, cursor inspection is unavailable and the pass uses its random fallback start.
Cursor state never proves an owner
free. A candidate in flight may finish its own proof and reclaim rechecks — on the dead-and-reclaimed
path up to three `sessionState` censuses, each with its own roughly five-second deadline — because
the window only gates starting the next candidate. Startup is therefore bounded by the enumeration
and sort plus the pass window plus that candidate's proof/rechecks, independently for each pass.
The guard never deletes old unowned system-temp caches.
Before claiming or deleting storage, Unix command/environment census also vetoes removal when a
process references its original temp path. This protects detached descendants that replace their
environment and drop the session token. Argument references conservatively retain files too;
they never grant authority to signal the matching process.
Absence of those strings alone cannot prove storage abandoned. On macOS the guard also reads bounded
`lsof` process/file fields; on Linux it reads same-account `/proc` cwd and file-descriptor links.
Both the original temp path and any moved claim payload path veto reclamation while a process holds
a working directory or open file there. An empty/unusable process census is unavailable monitoring
evidence, and denied, malformed, truncated, or incomplete file evidence retains storage.
On Linux, a descriptor that closes during inspection is checked with link and directory metadata.
Reopening the descriptor directory can recreate the scanner's own closed slot and cannot prove
that it remains open. A present slot or unavailable directory still retains storage.
After a Linux `ENOENT` inspection failure, fresh complete status may prove file release only for
a zombie whose PID and thread-group ID match the inspected PID, whose four UIDs match the guard,
and whose thread count is exactly one. A zombie leader with other threads remains uncertain.
This evidence must arrive within the existing proof deadline and never releases PID ownership
or signaling fences. Denied inspection and unavailable or malformed status still retain storage,
with one exception: a denied process whose `/proc` start time strictly precedes the supervisor
that created the storage is excused. A live supervisor's start is read from `/proc`; recovery of
an exited or crashed run, including a moved claim, compares against the `/proc` start ticks that
supervisor recorded in its ownership record at creation. Ticks count from boot, so a record from an
earlier boot can only excuse processes that cannot descend from it. A record without start ticks
excuses nothing. Its start time proves only that the process inherited no working directory or
descriptor from the run, not that it never opens the storage path later; an older same-account
process explicitly handed that path is, like an elevated descendant, outside this proof.
On macOS, an unreaped same-UID process positively sampled in zombie state has already released
its file table; this exception never releases process-identity or signaling fences.
File inspection checks same-UID process coverage again after reading files, so a process born
during inspection cannot disappear from the proof. On Linux, a newly listed live same-UID process
permits one complete replacement inspection of the full fresh process list, within at most two
observations. On macOS, `lsof` races the processes it reads: a descriptor that closes between field
reads leaves an otherwise valid catalog missing only its type; a same-UID process `lsof` listed
can refuse inspection once it execs a set-user-ID binary such as the `ps` every concurrent guard
runs, and a refused process found exited or under another UID right after the catalog is outside
this census, so the catalog is discarded for a fresh observation without a stable reason, while a
refused process still same-UID and alive keeps the stable denied-inspection reason; and a live same-UID process,
whether newborn or already listed, can be absent from a whole-account catalog. Other work on a busy
host keeps starting such processes, so a fresh whole catalog may never be complete. A missed
process found gone after the observation's closing process list was taken, whether listed there
and gone at its first liveness check, or found alive then and gone before its state sample or by
its scoped read, never contributes to proof of release: it may have forked a storage user after
that list, so the census takes a fresh whole observation, whose lists include any heir. An
observation with such an exited process spends no scoped read. A missed process listed only in the
opening list and gone at its first liveness check exited before the closing list, which therefore
holds any child it forked, so it needs no fresh observation. A same-UID zombie needs no coverage,
since XNU closes its file table first, but it may have forked before it became a zombie, so an
observation with one still takes the closing parent list below. An omitted process with another or
unsampled UID retains storage at once. Every other omitted process, in any sampled state including
`ps`'s undetermined `?`, is read directly in the same observation with a PID-scoped, same-UID
`lsof`: a storage path there is a live use; an exit status other than 0 or 1, unusable output or
a process that was not requested retains storage at once; a refused inspection leaves the process
uncovered, keeping the stable denied-inspection reason unless the refused process exited or left
the account; a catalog missing only a descriptor type, or one that does not list a missed process,
leaves it uncovered. A missed
process read clean, or a skipped zombie, may already have handed storage to a new process, so
before such an observation can prove release the census takes one closing same-UID process list
with parents. A process absent from the observation's earlier lists whose parent is a missed
process, including a zombie, another such newcomer, or launchd sends the census to a fresh whole
observation; newcomers with other parents, and every other account's processes, are ignored so
the census converges while other work starts processes. A process already listed and
inspected that opens storage, or starts a storage user, afterwards remains outside this sampled
proof. Coverage counts only within one observation and is never pooled across catalogs. An
observation left uncovered, or a catalog missing a descriptor type, is discarded for a wholly
fresh catalog and process list until one is covered or the five-second proof deadline expires;
expiry retains storage with the last omission as its reason.
Only wholly complete replacement evidence permits deletion; another uncovered process, ambiguous
identity, malformed catalog, denied inspection or unavailable evidence retains storage. Processes created after the final proof remain outside
that observation; this is conservative sampled evidence, not a guarantee of continuous isolation.
Other Unix platforms without these file inspection APIs retain storage when proof is unavailable.

Automatic Unix reclamation covers the guard's own UID and requires private `0700` owned storage.
Observed owned identities with another or uncertain UID retain storage. Privilege-changing or
elevated descendants are outside this automatic proof: unrelated other-account processes cannot
be inspected reliably without additional authority. No file-use match grants signal authority.

Hosted Linux unit shards prepare a fresh unprivileged account before installing dependencies.
A complete process census must show its numeric UID unused. The runner checkout stays unchanged.
An independent mirror transport preserves its actual checked-out HEAD, complete history and refs
in a fresh physical `0700` execution root under `/var/tmp`; shared objects and alternates are refused.
Setup changes ownership only of opened physical directories inside this fresh root, preserving
source files and external store inodes. The unit pnpm action installs its complete tool closure into
an independent job directory under `/var/tmp`, without granting access to runner HOME or caches.
The bootstrap uses `npm ci --ignore-scripts` against its reviewed official-registry lock. Its bundled
`get-pnpm` downloader verifies the exact selected wrapper and native platform package signatures
with pinned npm keys and verifies both tarball checksums before extraction. Setup checks the physical
native executable's platform and architecture, then executes that file directly for its version before
exporting PATH. Windows uses `pnpm.exe` directly. No lifecycle scripts, shell launchers, user config,
or global package-manager installation participate in this trust path.
Install and unit verification run through `setpriv` with cleared groups and capabilities,
`no_new_privs`, an explicit environment, and private `0700` HOME, store and temporary directories.
Before importing checkout source, stdlib admission validates all four UID/GID fields, source search/read
access, and read/execute access to Node and the complete bounded pnpm closure. Escaping tool symlinks
and unavailable access fail. Runtime admission repeats identity and private storage checks before pnpm; unavailable
tools or authority fail the job. The account uses its own frozen-install store.

Before each nightly unit shard starts parallel workers, the admitted helper runs the whole
`scripts/__tests__/resourceGuardStorage.spec.ts`, `scripts/__tests__/resourceGuard.spec.ts`, and
`scripts/__tests__/resourceGuardShowOutput.spec.ts` sequentially through the zero-assertion wrapper,
with one worker for each command. These real guard callers share conservative complete same-UID
file-use proof: unrelated concurrent process transitions can make a later cleanup sample unavailable.
Each command must finish successfully before the next starts. Failed or unavailable guard verification
blocks the remaining commands and parallel shard with the original failure status. After success,
the shard excludes exactly those three already-run files and keeps its normal worker setting.
Each other selected specification runs in exactly one shard.

No hosted Linux route runs those three files as the runner account. That account holds same-UID
processes the guard cannot fully inspect, so the guard correctly retains the storage it creates
there and each cleanup case reports a leak. The nightly unit shards are the only hosted Linux unit
route and use this fresh-account helper. To exercise the Darwin-only `lsof` and file-use census
cases directly, `guard-storage-macos` runs the whole `scripts/__tests__/resourceGuardStorage.spec.ts`
on `macos-latest` with `VITEST_MAX_WORKERS: 1` in pull-request validation when its closure, test
configuration or workflow definitions change, and unconditionally in Nightly. The review tooling
script suite excludes the three files: guard sources are not review tooling, so a head that changes
them takes the broad profile; Nightly then runs its isolated unit shards and `guard-storage-macos`.

Before install or Vitest concurrency, mandatory native verification starts a nondumpable same-UID
Python consumer with cwd and an open file in owned storage. It requires denied cwd inspection and
actual storage retention, then kills and reaps the consumer and requires reclamation. Missing Python
or uncertain cleanup fails preparation. This negative proof runs before workers because a denied
same-account process conservatively blocks the cleanup of every guard whose supervisor started
before it. Hosted account setup,
tool traversal and checkout post-step compatibility require current-head Linux evidence; a local
macOS port-controlled check cannot establish that acceptance.

New guard starts recover storage only after the supervisor and its descendants are proven dead.
Records bind UUIDs, process start identities, and directory identities. Atomic rename claims let
concurrent scavengers serialize one payload, and a claim retains its reclamation owner's identity
outside that payload until deletion finishes, so a second supervisor crash remains recoverable.
Live owners, reused or uncertain PID identities, malformed records, and symlinked ownership paths
are retained. Windows normal cleanup uses its tracked-tree proof; detached, reparented descendants
that drop the session token while retaining temp paths remain outside that platform's detection.
Windows cannot establish a complete command/environment/file-use census after supervisor death, so crashed
spawned runs there retain their storage for explicit inspection.

The guard samples available disk space on the system volume (`/`, or the SystemRoot drive on Windows)
without walking its directory tree, because filling that volume freezes the machine; other volumes
carry no reserve. It requires a 5 GiB free reserve at admission and throughout execution. Set
`--disk-reserve-mib <positive-integer>` or `SOURDAW_GUARD_DISK_RESERVE_MIB` to configure it; nested
guards inherit the chosen reserve. Supply the desired override again on `--recover`. Disk pressure
during a run stops the process tree with the existing `pressure` failure receipt and a disk-specific
diagnostic. Pressure at admission is a plain refusal with a non-zero exit and no receipt, since
nothing ran; its message carries the cleanup guidance (delete only definite regenerable caches and agent junk, never
anything a running process holds, report what was freed), which AGENTS.md deliberately omits.
Unavailable or invalid disk sampling fails closed with `monitor`. Cleanup uncertainty never turns a
stopped run into success.

A stopped `pnpm dev` command cannot prove recovery by exiting zero on its own. Supply an explicit
finite proof after `--`, for example `pnpm guard --recover --profile broad -- pnpm test:e2e
tests/e2e/launchFlows.spec.ts`. The guard runs that proof instead of replaying the server, from the
receipt's canonical in-lane directory and under the receipt's profile unless `--profile` overrides
it, as in that example; the memory budget resolves
against the proof command itself, so a `pnpm test:e2e` proof runs under its measured budget unless
`--max-rss-mib` overrides it. The proof is refused outright — exit 1 before anything spawns, leaving
the receipt stopped — while the recorded origin already answers: the proof's own server cannot take
an occupied port, so the run could only exercise the occupying server, which proves nothing about
this checkout's recovery. Stop the occupying server and retry. The proof child receives the recorded
port as `SOURDAW_E2E_PORT` and a
freshly issued per-run token as `SOURDAW_E2E_RUN_TOKEN` — no proof file the command tree could
fabricate, because the token only counts when a server stamps it, and the guard verifies the server
directly. While the proof runs, the guard itself polls the recorded loopback origin and requires a
response carrying this checkout's e2e marker AND this run's token before it clears the unchanged
original receipt; the token binds the observation to the run, so a leftover e2e server that binds
after the unserved-origin check stamps the checkout root but no (or a stale) token and cannot
satisfy the watch. What the guard can prove is that a server this proof started answered at the
recorded origin; what it cannot prove is that the browser suite exercised the app — the proof's
own exit code covers that. The guard still owns
resource enforcement and process-tree cleanup. An unrelated command's zero exit, an unmarked or
foreign server at the recorded origin, a failed proof, signal, timeout, resource stop, cleanup
leak, or concurrently replaced receipt preserves the stop. Explicit proofs require a recorded
`pnpm dev`, `pnpm run dev`, or literal `node scripts/e2eDevServer.ts PORT` receipt. The node launcher
requires the lane root as its recorded cwd, a canonical script path belonging to that lane, and
exactly one explicit decimal port from 1 through 65535; missing ports never use the current
environment. Other scripts, including `dev:no-hmr`, and extra node arguments are ineligible.
Explicit proofs cannot be combined with lint-target replacement; ordinary `--recover` replay is
unchanged.

Existing running commands and old lane copies keep their original guard. After this change lands,
their next verification must invoke the updated guard, or merge the fix into the owned lane when
needed. Do not rewrite or clean another agent's lane to upgrade it.
To use an approved updated checkout without changing the stopped lane, invoke that checkout's
`scripts/resourceGuard.ts` by absolute path with `node`, keeping the stopped lane as the working
directory and passing `--recover -- <finite-proof-command>`; lane detection, dependency preflight,
recorded cwd and receipt ownership still come from the stopped lane.

Vitest config is in `vite.config.ts` (`test` and `test.coverage` blocks). Global setup is `src/setupTests.ts`, which loads `@testing-library/jest-dom`. Coverage uses `@vitest/coverage-istanbul`.

CI owns lint and all TypeScript typechecks, including the spec-inclusive `tsconfig.json` check. Do not run lint or typecheck commands locally; use the pull request's CI results as their verification evidence. When you touch a spec, dummy factory, or model shape mirrored by fixtures, keep fixtures aligned with the real types and never silence errors with `any` or `@ts-expect-error`.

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
WebGPU hardware proof. An author who changes browser-visible behavior runs the exact affected
specs locally through the guard (`pnpm guard --profile broad -- pnpm test:e2e <spec>`) and reports
that evidence; reviewers rely on those runs and the latest nightly.

The deterministic selector in `scripts/prValidationScope.ts` reads the complete Git diff between
immutable base/head revisions, including both rename paths. It publishes `pr-validation-scope`
with the selected profile and lint plan and the reasons per path. Documentation and known
review tooling take the narrow profiles: a documentation-only pull request runs the standing static
and security jobs; explicitly known review tooling also runs script types, lint, the script unit
suite and review contracts. Application builds and native checks require a product or unclassified
change; Nightly owns the complete application unit suite. Unknown scripts, build configuration and mixed product changes keep
broad coverage. A change that touches only `tests/e2e/**` or `playwright.config.ts` still runs lint
and boundaries. A forced full validation run and the nightly retain their full scope. An AI judgment
cannot waive deterministic coverage. Missing selected files and malformed plans fail.
Pull requests run no CodeQL analysis and get no per-pull-request introduced-alert comparison: the
Nightly security-extended CodeQL job is the only CodeQL producer, so its findings are detected after
merge. The PR secret scan and dependency review remain in required validation.

### Required PR lint

The lint job reads the plan for the tested GitHub merge commit and checks it against its own
checkout. For deltas confined to regular Rust files under crate source or test directories, the
job records that it can skip the JavaScript and TypeScript lint engines. The job runs all lint engines
on the exact changed files when up to 20 existing regular files each qualify. In a
`src/**/__tests__/**/*.spec.ts` unit spec, only eligible test callback bodies can change. For
ordinary `.ts` modules under `src/{app,components,helpers,infra,modules,routes,utils}`, only
bodies of top-level named function declarations with explicit return types and typed identifier
parameters without defaults can change. Type queries and computed property names in a signature
can resolve body-local values, so those functions' bodies are ineligible. Declaration,
generated, vendor and other test or mock paths are outside the product scope. The proof preserves
imports, exports, signatures, and all other source outside the edited bodies byte for byte. Body
eligibility excludes syntax for loading modules, declaring ambient names, or publishing CommonJS
exports. A change can combine qualifying test and product edits.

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
job; `tooling-unit` remains.

The isolated coverage child computes shard assignments from the collected Vitest specs. It
requires exactly one copy of `src/modules/AiRuntime/__tests__/agentSystemAcceptance.spec.ts` and
reserves its measured cost on the final shard. It places the other measured expensive specs from longest
to shortest on the lightest shard. The remaining specs start in equal path-hash ranges. Each shard
keeps the portion of its range that fits its estimated capacity, and the excess fills the other
shards. Every collected project occurrence keeps its own specification. Vitest still orders the
selected files for dispatch. Nightly coverage shards reuse this measured balanced 8-shard sequencer,
the measured PR 8-shard layout, selected by the shard env `SOURDAW_PR_UNIT_COVERAGE_SHARD`; 22–31
minutes per shard were observed. Local runs use Vitest's default ordering.

The isolated coverage-shard runner checks the copied tested commit against its first parent.
On a two-parent integration checkout, a clean delta consisting entirely of existing collected
unit specs with only eligible test callback body edits uses the same body proof as focused lint.
The coverage sequencer moves those files ahead within their assigned shard, retaining Vitest's
order within each group. It enables Vitest's native bail in that shard so a test failure stops
queued work and returns a failing status. The other worker may complete ordinary files while an
affected file is running. A normal Nightly single-parent main commit, ambiguous provenance,
mixed changes, uncollected targets, and shards without affected specs take the normal full
dispatch. A passing shard runs every assigned specification once and produces its full Istanbul
report. Static import edges alone cannot justify dropping green-run specs that read files, expand
globs, or invoke tools. Narrowing successful runs would require proven dependency evidence for
those inputs and an independent full coverage check.

Refresh `scripts/prUnitTestDurations.ts` from successful full coverage runs on the hosted
Linux runners. Use per-file Vitest durations from the parallel coverage invocation in each
`Run shard` log. Take the median across runs and retain specs present in every source run with
at least 15 seconds of median test time, rounded to the nearest second. The sequencer also budgets
1.8 seconds of equivalent work per file for transforms, imports, environment and setup. This
estimate comes from the non-test share of the parallel Vitest duration per file, converted using
the ratio of test wall time to reported test time. Keep the isolated serial preflight outside
these estimates and compare any refresh against separate full runs.

Coverage applies to production TypeScript and TSX under `src/`. It excludes declarations, test
specs and test helpers, the test setup and the app bootstrap entry point. The coverage configuration
includes files the shards never import. The tested revision must cover at least 90% of changed executable
lines, counted once each using Istanbul statement-start line coverage. In main-commit mode the
aggregate requires the checkout to equal `GITHUB_SHA`, derives the base from the tested commit's
first parent and records the tested revision as `head`; it reads no base or head environment. The
diff uses the tested commit and its first parent, so reported lines match the tested tree even when
the base advances. A change without executable lines has an explicit zero-line result. If Istanbul
omits a file, the gate verifies that its tested Git blob has no Istanbul-instrumentable body. It
permits an empty body, static import and export declarations, and empty undecorated classes without
a base class. A missing executable file or shard fails the check.

The overall floors for lines, statements, branches and functions live in
`scripts/unitCoverageFloors.json`. They are measured from the merged report, in hundredths of
a percentage point rounded down. The gate compares exact counts to these floors and rejects
any proposed decrease against the tested base. The initial floors come from the hosted unit
suite's measured baseline. To raise them, review `measured-floors.json` in the unit coverage
artifact and commit the desired increases. A successful change must meet the proposed floors
as well as the changed-line minimum.

The nightly owns the full E2E matrix, Browser AI hardware admission, platform and desktop proofs
including the macOS native addon parity proof, full-history secret scan and security analysis. The
`native-parity` job builds the addon, requires the artifact the parity specs probe for, and runs the
addon parity specs; pull-request validation does not carry it. Production deployment waits on its
web-artifact legs. The nightly failure report observes every nightly leg, including `native-parity`,
without that proof blocking deploy. The Nightly unit-coverage aggregate is required by `deploy-web`
and `nightly-report`; a failure or skip blocks both.

The native render-invariance suite is nightly-only. Its cases live in
`crates/sourdaw-native/src/commands/graph/tests/render_invariance.rs`, are `#[ignore]`d and are
named `render_invariance_*`, so pull-request CI reports them ignored and spends nothing on them.
The nightly `native-macos` leg runs them in its `Native render invariance` step:
`cargo test --package sourdaw-native --features napi-addon render_invariance -- --ignored`.
They prove that a rich graph prints bit-identically twice and at a spread of block sizes up to
the live callback ceiling, that a latent built-in's real delay is the latency it declares (plus
any smear its source documents as deliberately undeclared), and that tone
level, pitch and musical time agree across sample rates. Stamped built-in device-parameter writes
are not yet in the block-size case: they land at the head of the block that reaches them, so they
join it once they land on their own frame.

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

### Nightly parity with PR validation

Nightly carries the non-diff-specific proofs that pull-request validation also runs, with the
same commands: the complete `native-linux` and `native-windows-crate` jobs, `guard-storage-macos`,
the macOS native-crate clippy step, the Windows audio-crate clippy and plugin-host test steps, the
Hosted installer systemd proof, and `scripts/checkSizeBaselineShrinks.ts`. A scheduled checkout's
`origin/main` equals `HEAD`, so an `origin/main` merge base would compare `HEAD` with itself.
Nightly static's `Resolve the Nightly size baseline base` step keeps the `origin/main` merge base
whenever it is a real base, so a workflow dispatch of a branch compares the whole dispatch diff
against `origin/main`; only when that merge base equals `HEAD` does it fall back to the
immediately prior main revision (the first parent, `HEAD^1`). It verifies the chosen base is a
strict ancestor of `HEAD` and passes it as `SOURDAW_SIZE_BASELINE_BASE`. The size-baseline,
quality-budget and native-exception comparisons all use that explicit base. Pull-request
validation keeps the default per-PR `origin/main` merge-base comparison. The two new native legs and `guard-storage-macos` join `nightly-report` needs but never
`deploy-web` needs, because they validate the desktop shell and guard tooling rather than the web
artifact.

The pull-request-only checks stay PR-only because they judge the pull request's base, head or
payload: `dependency-review`, the PR diff secret scan (`pr-secrets`), native transport mutation
sensitivity, and the PR scope/decide/validation-gate path. Moving them to Nightly would judge
the wrong revision or payload.
