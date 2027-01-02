import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const UNREGISTERED_FIX =
    'project lifecycle participants are not registered; call registerProjectLifecycle() from #/app/registerProjectLifecycle (bootstrap does this)';

describe('migrateModuleStoresAfterProjection', () => {
    beforeEach(() => {
        vi.resetModules();
    });

    afterEach(async () => {
        const { midiLearnStore, sanitizeMidiLearnState } = await import('#/modules/ControlSurface/stores');
        const { defaultTrackState, trackStore } = await import('#/modules/Arrangement/stores');

        midiLearnStore.set(sanitizeMidiLearnState(undefined));
        trackStore.set(defaultTrackState);
        vi.restoreAllMocks();
    });

    it('throws when project lifecycle participants have not been registered', async () => {
        const { migrateModuleStoresAfterProjection } = await import('../migrateModuleStoresAfterProjection');

        expect(() => migrateModuleStoresAfterProjection()).toThrow(
            `migrateModuleStoresAfterProjection: ${UNREGISTERED_FIX}`
        );
    });

    it('invokes migrateAfterProjection on registered participants in order', async () => {
        const { projectLifecycleRegistry } = await import('../../projectLifecycleRegistry');
        const { migrateModuleStoresAfterProjection } = await import('../migrateModuleStoresAfterProjection');
        const calls: string[] = [];

        projectLifecycleRegistry.configure([
            { module: 'First', migrateAfterProjection: () => calls.push('First') },
            { module: 'Second' },
            { module: 'Third', migrateAfterProjection: () => calls.push('Third') },
        ]);

        migrateModuleStoresAfterProjection();

        expect(calls).toEqual(['First', 'Third']);
    });

    it('binds legacy fermenterGlobalParam mappings in midiLearnStore once through production lifecycle registration', async () => {
        const { registerProjectLifecycle } = await import('#/app/registerProjectLifecycle');
        const { migrateModuleStoresAfterProjection } = await import('../migrateModuleStoresAfterProjection');
        const { defaultTrackState, trackStore } = await import('#/modules/Arrangement/stores');
        const { createTrack } = await import('#/modules/Arrangement/useCases');
        const { midiLearnStore, sanitizeMidiLearnState } = await import('#/modules/ControlSurface/stores');
        const { setMidiLearnDependencies } = await import('#/modules/ControlSurface/useCases');
        const { findFermenterDevice } = await import('#/modules/Fermenter/useCases');

        registerProjectLifecycle();

        trackStore.set({
            ...defaultTrackState,
            tracks: [
                {
                    ...createTrack({ id: 'track-1', name: 'Track 1', kind: 'midi' }),
                    devices: [
                        { id: 'ferm1', name: 'Fermenter 1', type: 'fermenter', bypassed: false, parameterValues: {} },
                    ],
                },
                {
                    ...createTrack({ id: 'track-2', name: 'Track 2', kind: 'midi' }),
                    devices: [
                        { id: 'ferm2', name: 'Fermenter 2', type: 'fermenter', bypassed: false, parameterValues: {} },
                    ],
                },
            ],
        });

        setMidiLearnDependencies({
            setTrackGainArrangement: vi.fn(),
            setTrackPanArrangement: vi.fn(),
            setDeviceParameter: vi.fn(),
            setFermenterMappedParam: vi.fn(),
            findFermenterDevice,
            recordAutomationValue: vi.fn(),
            getTransportIsPlaying: () => false,
            getTransportPlayheadPosition: () => 0,
            getAllTracks: () => trackStore.value?.tracks ?? [],
            resolveDeviceParameterRange: () => null,
            resolveFermenterParameterRange: () => null,
        });

        midiLearnStore.set({
            ...sanitizeMidiLearnState(undefined),
            mappings: [
                {
                    id: 'legacy-map',
                    channel: 0,
                    cc: 10,
                    targetType: 'fermenterGlobalParam',
                    paramId: 'oscLevel',
                    minValue: 0,
                    maxValue: 1,
                },
                {
                    id: 'bound-map',
                    channel: 0,
                    cc: 11,
                    targetType: 'fermenterGlobalParam',
                    deviceId: 'ferm2',
                    paramId: 'filterCutoff',
                    minValue: 20,
                    maxValue: 20000,
                },
            ],
        });

        const setSpy = vi.spyOn(midiLearnStore, 'set');

        migrateModuleStoresAfterProjection();

        expect(setSpy).toHaveBeenCalledTimes(1);
        expect(midiLearnStore.value?.mappings).toEqual([
            expect.objectContaining({ id: 'legacy-map', deviceId: 'ferm1' }),
            expect.objectContaining({ id: 'bound-map', deviceId: 'ferm2' }),
        ]);

        // Re-running with no remaining legacy mappings does not rewrite the store.
        setSpy.mockClear();
        migrateModuleStoresAfterProjection();
        expect(setSpy).not.toHaveBeenCalled();
    });
});
