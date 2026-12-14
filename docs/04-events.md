# Events

Cross-module communication via domain events enables loose coupling. This guide explains how to define, publish, and subscribe to events. The event infrastructure lives in `src/infra/events/` and is built around `createEventBus<TEventMap>()` — a fully typed, functional event bus. Event payloads often inform cache invalidations or UI updates in [state management](./03-state-management.md).

## Core workflow

The process of using events follows three main steps:

1. **[Define an Event](#1-define-the-event)**: Define a typed payload in the app's `EventMap`.
2. **[Publish an Event](#2-publish-the-event)**: Emit the event from a use case after a business operation completes.
3. **[Subscribe to an Event](#3-subscribe-to-the-event)**: Listen for the event in other modules to trigger side effects, such as cache updates or analytics tracking.

---

## Inter-module communication

Domain events enable modules to communicate without direct dependencies:

```mermaid
graph TB
    A[Track Module] -->|TrackRemovedEvent| B[Event Bus]
    B --> C[Mixer Module]
    B --> D[AudioEngine Module]
    B --> E[Timeline Module]

    style B fill:#e8f5e9
```

**Benefits:**

- **Loose coupling**: Modules remain independent and testable
- **Framework agnostic**: Events work across different layers and technologies
- **Type safety**: Strong typing prevents communication errors
- **Async completion**: `emit` invokes handlers synchronously until their own awaits and returns a promise that settles after async handlers
- **Extensibility**: New modules can subscribe without modifying existing code

## Event implementation

### 1. Define the event

Events are plain typed payloads defined in the app's `AppEvents` map. Each event is a string key mapped to a payload type.

#### Event map and payload definition

All event payloads are defined as plain types in module `events/` folders, then assembled into the central `AppEvents` map:

```typescript
// Arrangement/events/TrackRemovedEvent.ts
export type TrackRemovedPayload = { trackId: string };

// Arrangement/events/TrackSelectionChangedEvent.ts
export type TrackSelectionChangedPayload = { trackId: string | null; previousTrackId: string | null };

// app/registerDependencies.ts
import { createEventBus } from '#/infra/events/createEventBus';
import { type TrackRemovedPayload, type TrackSelectionChangedPayload } from '#/modules/Arrangement/events';

export type AppEvents = {
    'track.removed': TrackRemovedPayload;
    'track.selectionChanged': TrackSelectionChangedPayload;
};

export const eventBus = createEventBus<AppEvents>();
```

#### Event naming conventions

Use `noun.pastTense` dot-separated string keys for lifecycle events (some domains use `domain.verb`, e.g. `panel.showDevice`, `zoom.toFit`):

```typescript
// ✅ Clear, descriptive names (all real keys)
'track.removed';
'audioDevice.loaded';
'yeast.notesOff';

// ❌ Vague or unclear names
'transport';
'update';
'data.changed';
```

### 2. Publish the event

Publish events from business operations, typically at the end of a use case after the primary action has succeeded.

#### Publishing from use cases

```typescript
// Arrangement/useCases/publishTrackRemoved.ts — inject the module event bus token
import { inject } from '#/infra/di/inject';
import { type TrackRemovedPayload } from '../events/TrackRemovedEvent';
import { ArrangementEventBus } from './arrangementEventBus';

export const publishTrackRemoved = inject({ eventBus: ArrangementEventBus })(
    ({ eventBus }) =>
        function publishTrackRemoved(payload: TrackRemovedPayload): Promise<void> {
            return eventBus.emit('track.removed', payload);
        }
);
```

> [!IMPORTANT]
> `eventBus.emit()` returns `Promise<void>`. Return it, await it, or prefix it with `void` to satisfy `@typescript-eslint/no-floating-promises`.

When publishing events, ensure the payload contains sufficient, immutable context so that subscribers can act on the event without needing to make additional API calls to fetch related data.

### 3. Subscribe to the event

Subscribe to events in other domains to trigger side effects, such as updating a cache, sending analytics, or starting a new workflow. Handlers should be kept small and delegate any long-running or complex work to use cases.

#### Cross-module event handling

The app owns composition. `registerDependencies.ts` creates `eventBus`. `bootstrapApplication`
calls `wireModuleEventBuses`, which passes it to `setArrangementEventBus` and other module setters.
The Arrangement setter uses `Container.set` for the injected publishing token. `main.tsx` also calls
`registerNotificationEventBus()` before rendering `ApplicationFirstPaint`. Module code must not import the app bus (`production-code-no-composition-root`).

Pass a narrow subscription interface to a module registrar. The receiving module owns its updates.
Return the disposer when the subscriber has a bounded lifetime:

```typescript
// Illustrative Mixer subscriber
import { type TrackRemovedPayload } from '#/modules/Arrangement/events';

type TrackRemovedSubscriptions = {
    on: (event: 'track.removed', handler: (payload: TrackRemovedPayload) => void) => () => void;
};

export function initMixerSubscribers(events: TrackRemovedSubscriptions): () => void {
    return events.on('track.removed', ({ trackId }) => {
        removeMixerTrack(trackId); // Mixer owns this update
    });
}
```

App wiring supplies the bus. Publishers use small injected tokens, payloads stay pure, and events
report outcomes. Commands express intent to the owning module. Hooks receive the bus and clean up subscriptions in an effect. Use `useEffectEvent` for changing callbacks.

## Testing event flows

For a complete guide on our testing philosophy and patterns, see the [testing](./06-testing.md) documentation. The following examples show patterns specific to event-driven architectures.

The infra provides test helpers in `#/infra/events/testing/`:

- `recordEvents(bus)` — records all events emitted on the bus; access `.entries` to inspect

### Event handler testing

Test event handlers in isolation using `createEventBus()`:

```typescript
// Mixer/useCases/__tests__/trackEventHandlers.spec.ts
import { createEventBus } from '#/infra/events/createEventBus';

describe('initMixerSubscribers', () => {
    it('should drop the mixer row when track.removed fires', async () => {
        const bus = createEventBus<AppEvents>();
        // wire up the subscriber against the test bus
        initMixerSubscribers(bus);

        await bus.emit('track.removed', { trackId: 'track-456' });

        expect(getMixerTracksStore().value).not.toContainEqual(expect.objectContaining({ trackId: 'track-456' }));
    });
});
```

### Event publishing testing

Test event publishing from use cases using `recordEvents`:

```typescript
// Arrangement/useCases/__tests__/publishTrackRemoved.spec.ts
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { createEventBus } from '#/infra/events/createEventBus';
import { recordEvents } from '#/infra/events/testing/recordEvents';

describe('publishTrackRemoved', () => {
    it('should emit track.removed with the removed track id', async () => {
        const bus = createEventBus<AppEvents>();
        const recorder = recordEvents(bus);
        injectDependencies(publishTrackRemoved, { eventBus: bus });

        await publishTrackRemoved({ trackId: 'track-1' });

        expect(recorder.entries).toContainEqual(
            expect.objectContaining({ event: 'track.removed', payload: { trackId: 'track-1' } })
        );
        recorder.stop();
    });
});
```

### Event payload guidelines

Include sufficient context for event handlers:

```typescript
// ✅ Event provides rich context, enabling subscribers to act without needing to perform additional lookups.
export type ProjectSettingsChangedPayload = {
    readonly projectId: string;
    readonly previousBpm: number;
    readonly newBpm: number;
    readonly sampleRate: number;
    readonly changedBy: string;
};

// ❌ Minimal context requires additional lookups
export type ProjectSettingsChangedPayload = {
    readonly projectId: string;
    readonly newBpm: number;
};
```
