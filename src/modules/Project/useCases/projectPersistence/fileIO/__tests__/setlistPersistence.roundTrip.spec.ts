import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { defaultSetlistState, setlistStore, type SetlistItem, type SetlistState } from '#/modules/Setlist/stores';

import { hydrateArrangementStoreFromProjectData } from '../../helpers/hydrateArrangementStoreFromProjectData';
import { hydrateModuleStoresFromProjectData } from '../../helpers/hydrateModuleStoresFromProjectData';
import { isHydratableProjectData } from '../../helpers/isHydratableProjectData';
import { buildProjectData } from '../buildProjectData';

vi.mock('../../../arrangement/syncCurrentArrangementToStore', () => ({
    syncCurrentArrangementToStore: vi.fn(),
}));

const THREE_SONG_ITEMS: SetlistItem[] = [
    {
        id: 'sli-opener',
        name: 'Opening Jam',
        projectPath: '/sets/opening.sourdaw',
        bpm: 118,
        timeSignature: { numerator: 4, denominator: 4 },
        estimatedDuration: 215,
        notes: 'Count in on hi-hat',
        programChange: { channel: 1, program: 12 },
        color: '#e11d48',
        autoStop: false,
        gapSeconds: 3,
        markers: [{ beatOffset: 16, name: 'Chorus' }],
    },
    {
        id: 'sli-ballad',
        name: 'Midnight Ballad',
        projectPath: null,
        bpm: 76,
        timeSignature: { numerator: 3, denominator: 4 },
        estimatedDuration: 310,
        notes: 'Warm pad',
        programChange: null,
        color: '#0284c7',
        autoStop: true,
        gapSeconds: 5,
        markers: [],
    },
    {
        id: 'sli-encore',
        name: 'Final Encore',
        projectPath: null,
        bpm: null,
        timeSignature: null,
        estimatedDuration: 260,
        notes: '',
        programChange: { channel: 2, program: 4 },
        color: '#16a34a',
        autoStop: true,
        gapSeconds: 0,
        markers: [
            { beatOffset: 0, name: 'Intro' },
            { beatOffset: 64, name: 'Outro' },
        ],
    },
];

const SAVED_SETLIST: SetlistState = {
    name: 'Autumn Tour 2026',
    items: THREE_SONG_ITEMS,
    currentIndex: 2,
    autoAdvance: true,
    countInBars: 2,
};

async function reopenFromNamedProjectJson(): Promise<void> {
    const built = await buildProjectData();
    if (!built) {
        throw new Error('expected buildProjectData to produce a snapshot');
    }
    const namedProjectJson = JSON.stringify(built.data);
    const onDisk: unknown = JSON.parse(namedProjectJson);

    setlistStore.set({ ...defaultSetlistState, items: [] });

    if (!isHydratableProjectData(onDisk)) {
        throw new Error('the snapshot this build just wrote was rejected by its own import validator');
    }
    hydrateArrangementStoreFromProjectData({ data: onDisk, preserveSavedArrangements: true });
    hydrateModuleStoresFromProjectData(onDisk);
}

describe('Setlist persistence across a named-project reopen', () => {
    beforeEach(() => {
        fillAudioEngineToken();
        registerProjectLifecycle();
        registerSupportingServicePorts();
        setlistStore.set({ ...defaultSetlistState, items: [] });
    });

    it('writes the durable setlist without the runtime currentIndex into the saved project', async () => {
        setlistStore.set(SAVED_SETLIST);

        const built = await buildProjectData();

        expect(built?.data.setlist).toEqual({
            name: 'Autumn Tour 2026',
            items: THREE_SONG_ITEMS,
            autoAdvance: true,
            countInBars: 2,
        });
        expect(built?.data.setlist && 'currentIndex' in built.data.setlist).toBe(false);
    });

    it('restores name, items, order, durations, autoStop, gapSeconds, countInBars, autoAdvance, and metadata on reopen while resetting currentIndex to 0', async () => {
        setlistStore.set(SAVED_SETLIST);

        await reopenFromNamedProjectJson();

        expect(setlistStore.value).toEqual({
            name: 'Autumn Tour 2026',
            items: THREE_SONG_ITEMS,
            currentIndex: 0,
            autoAdvance: true,
            countInBars: 2,
        });
    });

    it('opens a project saved without a setlist field cleanly with the default empty setlist', async () => {
        const built = await buildProjectData();
        if (!built) {
            throw new Error('expected buildProjectData to produce a snapshot');
        }
        const legacySnapshot = JSON.parse(JSON.stringify(built.data)) as Record<string, unknown>;
        delete legacySnapshot.setlist;

        setlistStore.set(SAVED_SETLIST);

        if (!isHydratableProjectData(legacySnapshot)) {
            throw new Error('expected project without setlist field to remain hydratable');
        }
        hydrateArrangementStoreFromProjectData({ data: legacySnapshot, preserveSavedArrangements: true });
        hydrateModuleStoresFromProjectData(legacySnapshot);

        expect(setlistStore.value).toEqual(defaultSetlistState);
    });
});
