import { beforeEach, describe, expect, it } from 'vitest';

import { defaultSoloModeState, defaultTrackState, soloModeStore, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

import { readSoloWithheldPadIndexes } from '../readSoloWithheldPadIndexes';

const toasterDevice = {
    id: 'kit-device',
    name: 'Toaster',
    type: 'toaster',
    bypassed: false,
    parameterValues: {},
};

function kitTrack(devices = [toasterDevice]) {
    return { ...createTrack({ id: 'kit', name: 'Kit', kind: 'folder', withoutDefaultDevice: true }), devices };
}

function padTrack(id: string, parentId = 'kit') {
    return {
        ...createTrack({ id, name: id, kind: 'midi', withoutDefaultDevice: true }),
        parentId,
        outputId: parentId,
    };
}

function publish(tracks: ReturnType<typeof createTrack>[]): void {
    trackStore.set({ ...defaultTrackState, tracks });
}

describe('readSoloWithheldPadIndexes', () => {
    beforeEach(() => {
        soloModeStore.set(defaultSoloModeState);
        trackStore.set(defaultTrackState);
    });

    it('withholds nothing while no solo is engaged', () => {
        publish([kitTrack(), padTrack('pad-a'), padTrack('pad-b')]);

        expect([...readSoloWithheldPadIndexes('kit-device')]).toEqual([]);
    });

    it('withholds every pad index of a withheld kit that has no pad tracks', () => {
        publish([
            kitTrack(),
            { ...createTrack({ id: 'lead', name: 'Lead', kind: 'audio', withoutDefaultDevice: true }), soloed: true },
        ]);

        expect([...readSoloWithheldPadIndexes('kit-device')].sort((left, right) => left - right)).toEqual(
            Array.from({ length: 16 }, (_, index) => index)
        );
    });

    it.each(['sip', 'pfl'] as const)(
        'keeps only the pad tracks that are not withheld of a withheld kit in %s',
        (soloMode) => {
            soloModeStore.set({ soloMode });
            const padA = { ...padTrack('pad-a'), soloed: true };
            publish([kitTrack(), padA, padTrack('pad-b')]);

            expect([...readSoloWithheldPadIndexes('kit-device')].sort((left, right) => left - right)).toEqual(
                Array.from({ length: 15 }, (_, index) => index + 1)
            );
        }
    );

    it('withholds nothing from a Solo Safe kit', () => {
        publish([
            { ...kitTrack(), soloSafe: true },
            padTrack('pad-a'),
            { ...createTrack({ id: 'lead', name: 'Lead', kind: 'audio', withoutDefaultDevice: true }), soloed: true },
        ]);

        expect([...readSoloWithheldPadIndexes('kit-device')]).toEqual([]);
    });

    it('withholds every pad when a VCA solo is the only solo engaged', () => {
        const vca = {
            ...createTrack({ id: 'vca-1', name: 'VCA', kind: 'vca', withoutDefaultDevice: true }),
            soloed: true,
        };
        const lead = {
            ...createTrack({ id: 'lead', name: 'Lead', kind: 'audio', withoutDefaultDevice: true }),
            vcaGroupId: 'vca-1',
        };
        publish([kitTrack(), vca, lead]);

        expect([...readSoloWithheldPadIndexes('kit-device')].sort((left, right) => left - right)).toEqual(
            Array.from({ length: 16 }, (_, index) => index)
        );
    });
});
