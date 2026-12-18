/**
 * Seeded random-walk property tests over the real `executeAppAction` write path and the Automerge
 * document: random valid edits, then undo, redo, and a save/reopen through the real persistence path.
 *
 * Nightly only, by owner decision: PR CI is a bottleneck, so the whole suite is gated behind
 * SOURDAW_PROPERTY_WALKS=1 and the nightly workflow's static job sets it. An ungated run collects this
 * file and skips every case without importing the application.
 *
 * Run locally (from a lane, guarded):
 *   env SOURDAW_PROPERTY_WALKS=1 node scripts/resourceGuard.ts --profile focused --show-output -- \
 *     pnpm test:run src/app/__tests__/editUndoPropertyWalk.integration.spec.ts
 * Knobs: SOURDAW_PROPERTY_WALK_SEEDS (how many seeds, 1..N), SOURDAW_PROPERTY_WALK_STEPS (steps per walk),
 * SOURDAW_PROPERTY_WALK_SEED (run exactly that one seed, to reproduce a failure).
 *
 * Known defects: the walks found real undo defects in product code (KNOWN_UNDO_DEFECTS in the walk helper
 * lists each with its symptom, the seed and prefix that found it, and the narrow handling that keeps the
 * random walks passing). Each also has a pinned `it.fails` case below: a deterministic explicit action list
 * that asserts the exact correct behaviour. It fails today, so it passes as an expected failure; when the
 * product is fixed it starts passing, `it.fails` turns red, and that is the signal to delete the exclusion
 * (the handling in KNOWN_UNDO_DEFECTS) and the pinned case together.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type * as WalkModule from './editUndoPropertyWalk';
import type { WalkProperty } from './editUndoPropertyWalk';

const WALKS_ENABLED = process.env.SOURDAW_PROPERTY_WALKS === '1';
const DEFAULT_SEED_COUNT = 24;
const DEFAULT_STEP_COUNT = 60;
const SPEC_PATH = 'src/app/__tests__/editUndoPropertyWalk.integration.spec.ts';
/** One property across every seed; the walks are sequential, so this is a generous per-case budget. */
const PROPERTY_TIMEOUT_MS = 170_000;
const IMPORT_TIMEOUT_MS = 170_000;

function readPositiveInteger(name: string, fallback: number): number {
    const raw = process.env[name];
    if (raw === undefined || raw === '') {
        return fallback;
    }
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`${name} must be a positive integer, got "${raw}"`);
    }
    return parsed;
}

function readSeeds(): number[] {
    const single = process.env.SOURDAW_PROPERTY_WALK_SEED;
    if (single !== undefined && single !== '') {
        return [readPositiveInteger('SOURDAW_PROPERTY_WALK_SEED', 1)];
    }
    const count = readPositiveInteger('SOURDAW_PROPERTY_WALK_SEEDS', DEFAULT_SEED_COUNT);
    return Array.from({ length: count }, (_, index) => index + 1);
}

describe.runIf(WALKS_ENABLED)('edit/undo property walks (nightly)', () => {
    let walk: typeof WalkModule;
    const steps = readPositiveInteger('SOURDAW_PROPERTY_WALK_STEPS', DEFAULT_STEP_COUNT);
    const seeds = readSeeds();
    const familyCounts: Record<string, number> = {};

    // Importing the application graph is the slow part of a cold run.
    beforeAll(async () => {
        walk = await import('./editUndoPropertyWalk');
    }, IMPORT_TIMEOUT_MS);

    afterAll(() => {
        // The families a walk drew from, so a run reports what it actually covered.
        process.stdout.write(`property walk action coverage: ${JSON.stringify(familyCounts)}\n`);
    });

    /** Walks every seed (a failing one throws with its shrunk reproduction) and returns the steps each ran. */
    async function runProperty(property: WalkProperty): Promise<number[]> {
        const stepsRun: number[] = [];
        for (const seed of seeds) {
            const reproduceCommand = `env SOURDAW_PROPERTY_WALKS=1 SOURDAW_PROPERTY_WALK_SEED=${seed} SOURDAW_PROPERTY_WALK_STEPS=${steps} node scripts/resourceGuard.ts --profile focused --show-output -- pnpm test:run ${SPEC_PATH}`;
            const outcome = await walk.runWalkProperty({ property, seed, steps, reproduceCommand });
            for (const [family, count] of Object.entries(outcome.familyCounts)) {
                familyCounts[family] = (familyCounts[family] ?? 0) + count;
            }
            stepsRun.push(outcome.script.length);
        }
        return stepsRun;
    }

    it(
        'undoing every random action returns the durable project state to the start',
        async () => {
            expect(await runProperty('undo-all')).toEqual(seeds.map(() => steps));
        },
        PROPERTY_TIMEOUT_MS
    );

    it(
        'redoing every undone random action returns the durable project state to the end of the walk',
        async () => {
            expect(await runProperty('redo-all')).toEqual(seeds.map(() => steps));
        },
        PROPERTY_TIMEOUT_MS
    );

    it(
        'saving and reopening through the real persistence path preserves the project state',
        async () => {
            expect(await runProperty('save-reopen')).toEqual(seeds.map(() => steps));
        },
        PROPERTY_TIMEOUT_MS
    );

    it(
        'interleaved edits, undos and redos keep the stores in agreement with the document',
        async () => {
            expect(await runProperty('interleaved')).toEqual(seeds.map(() => steps));
        },
        PROPERTY_TIMEOUT_MS
    );

    // Pinned reproductions of KNOWN_UNDO_DEFECTS. Each runs the shortest explicit action list and asserts
    // exact undo, so it fails until the product is fixed (see the file header).
    it.fails(
        'known defect D1-move-marker-rounds-undo: undoing a move off a fractional marker beat restores the beat',
        async () => {
            const failure = await walk.runExactUndoReproduction([
                { type: 'addMarker', payload: { markerId: 'marker-pin', beat: 2.5, name: 'Pinned' } },
                { type: 'moveMarker', payload: { markerId: 'marker-pin', beat: 10 } },
            ]);
            expect(failure).toBeNull();
        },
        PROPERTY_TIMEOUT_MS
    );

    it.fails(
        'known defect D2-restore-track-reorders-automation-lanes: undoing removeTrack restores automation lane order',
        async () => {
            const failure = await walk.runExactUndoReproduction([
                {
                    type: 'addTrack',
                    payload: { id: 'track-pin-a', kind: 'audio', initialAlternativeId: 'track-pin-a-alt' },
                },
                {
                    type: 'addTrack',
                    payload: { id: 'track-pin-b', kind: 'audio', initialAlternativeId: 'track-pin-b-alt' },
                },
                {
                    type: 'addAutomationLane',
                    payload: { trackId: 'track-pin-a', parameterId: 'pan', parameterName: 'Pan', laneId: 'lane-pin-a' },
                },
                {
                    type: 'addAutomationLane',
                    payload: { trackId: 'track-pin-b', parameterId: 'pan', parameterName: 'Pan', laneId: 'lane-pin-b' },
                },
                { type: 'removeTrack', payload: { trackId: 'track-pin-a' } },
            ]);
            expect(failure).toBeNull();
        },
        PROPERTY_TIMEOUT_MS
    );

    it.fails(
        'known defect D3-restore-track-writes-empty-slots: undoing removeTrack leaves modulation and sidechainRoutes absent',
        async () => {
            const failure = await walk.runExactUndoReproduction([
                {
                    type: 'addTrack',
                    payload: { id: 'track-pin-bus', kind: 'bus', initialAlternativeId: 'track-pin-bus-alt' },
                },
                { type: 'removeTrack', payload: { trackId: 'track-pin-bus' } },
            ]);
            expect(failure).toBeNull();
        },
        PROPERTY_TIMEOUT_MS
    );
});
