import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { type RuntimeLogger } from '#/infra/logger/runtimeLogger';

import { addMidiFx } from '../addMidiFx';
import { bypassMidiFx } from '../bypassMidiFx';
import { previewMidiFxParam } from '../previewMidiFxParam';
import { removeMidiFx } from '../removeMidiFx';
import { updateMidiFxParam } from '../updateMidiFxParam';

type TestMidiFx = {
    id: string;
    name: string;
    type: string;
    bypassed: boolean;
    parameterValues: Record<string, number>;
};

type TestTrack = {
    kind: string;
    midiFx: TestMidiFx[];
};

function makeRuntimeLogger() {
    return {
        debug: vi.fn<RuntimeLogger['debug']>(),
        info: vi.fn<RuntimeLogger['info']>(),
        warn: vi.fn<RuntimeLogger['warn']>(),
        error: vi.fn<RuntimeLogger['error']>(),
    } satisfies RuntimeLogger;
}

const mocks = vi.hoisted(() => ({
    getTrackById: vi.fn(),
    updateTrack: vi.fn(),
    updatedTrack: null as TestTrack | null,
    addMidiFxToStrip: vi.fn(),
    updateMidiFxBypass: vi.fn(),
    updateMidiFxParam: vi.fn(),
    removeMidiFxFromStrip: vi.fn(),
}));

vi.mock('../../../repositories/track/getTrackById', () => ({
    getTrackById: mocks.getTrackById,
}));

vi.mock('../../updateTrack', () => ({
    updateTrack: mocks.updateTrack,
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    addMidiFxToStrip: mocks.addMidiFxToStrip,
    updateMidiFxBypass: mocks.updateMidiFxBypass,
    updateMidiFxParam: mocks.updateMidiFxParam,
    removeMidiFxFromStrip: mocks.removeMidiFxFromStrip,
}));

const residue: TestMidiFx = {
    id: 'fx-1',
    name: 'Arp',
    type: 'arp',
    bypassed: false,
    parameterValues: {},
};

describe('dormant VCA MIDI FX eligibility', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.updatedTrack = null;
        mocks.getTrackById.mockReturnValue({ id: 'vca-1', kind: 'vca', midiFx: [residue] });
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater({ kind: 'vca', midiFx: [residue] });
        });
    });

    it('rejects add, bypass, and parameter updates before project or engine work', () => {
        addMidiFx('vca-1', 'arp');
        bypassMidiFx('vca-1', 'fx-1', true);
        updateMidiFxParam({ trackId: 'vca-1', fxId: 'fx-1', paramId: 'rate', value: 2 });

        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.addMidiFxToStrip).not.toHaveBeenCalled();
        expect(mocks.updateMidiFxBypass).not.toHaveBeenCalled();
        expect(mocks.updateMidiFxParam).not.toHaveBeenCalled();
    });

    it('removes dormant VCA residue from project truth and engine state', () => {
        expect(removeMidiFx('vca-1', 'fx-1')).toBe(true);

        expect(mocks.updatedTrack).toEqual({ kind: 'vca', midiFx: [] });
        expect(mocks.removeMidiFxFromStrip).toHaveBeenCalledWith('vca-1', 'fx-1');
    });

    it('preserves the non-MIDI project no-op and returns false while still attempting engine cleanup', () => {
        for (const kind of ['audio', 'bus', 'master', 'folder'] as const) {
            vi.clearAllMocks();
            mocks.updatedTrack = null;
            mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
                mocks.updatedTrack = updater({ kind, midiFx: [residue] });
            });

            expect(removeMidiFx(`${kind}-1`, 'fx-1')).toBe(false);

            expect(mocks.updatedTrack).toEqual({ kind, midiFx: [residue] });
            expect(mocks.removeMidiFxFromStrip).toHaveBeenCalledWith(`${kind}-1`, 'fx-1');
        }
    });
});

describe('MIDI-track MIDI FX operations', () => {
    const midiTrack = { id: 'midi-1', kind: 'midi', midiFx: [residue] };

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.addMidiFxToStrip.mockReset();
        mocks.updateMidiFxBypass.mockReset();
        mocks.updateMidiFxParam.mockReset();
        mocks.removeMidiFxFromStrip.mockReset();
        mocks.updatedTrack = null;
        mocks.getTrackById.mockReturnValue(midiTrack);
    });

    afterEach(() => {
        Container.clear();
    });

    it('addMidiFx appends a new fx to a midi track and notifies the engine', () => {
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater({ kind: 'midi', midiFx: [residue] });
        });

        addMidiFx('midi-1', 'velocity', 'Vel');

        expect(mocks.updatedTrack?.midiFx).toHaveLength(2);
        const added = mocks.updatedTrack?.midiFx[1];
        expect(added).toMatchObject({ name: 'Vel', type: 'velocity', bypassed: false });
        expect(mocks.addMidiFxToStrip).toHaveBeenCalledWith('midi-1', expect.any(String), 'velocity');
    });

    it('addMidiFx defaults the fx name to the uppercased type when none is given', () => {
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater({ kind: 'midi', midiFx: [] });
        });

        addMidiFx('midi-1', 'arp');

        expect(mocks.updatedTrack?.midiFx[0]?.name).toBe('ARP');
    });

    it('addMidiFx initializes the fx array when the midi track has none yet', () => {
        // A midi track may carry no midiFx array at all; the spread must fall
        // back to [] instead of crashing on undefined.
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater({ kind: 'midi' } as TestTrack);
        });

        addMidiFx('midi-1', 'arp');

        expect(mocks.updatedTrack?.midiFx).toHaveLength(1);
        expect(mocks.updatedTrack?.midiFx[0]?.type).toBe('arp');
    });

    it('bypassMidiFx flips the bypassed flag on the matched fx and syncs the engine', () => {
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater({ kind: 'midi', midiFx: [residue] });
        });

        bypassMidiFx('midi-1', 'fx-1', true);

        expect(mocks.updatedTrack?.midiFx[0]?.bypassed).toBe(true);
        expect(mocks.updateMidiFxBypass).toHaveBeenCalledWith('midi-1', 'fx-1', true);
    });

    it('updateMidiFxParam sets the parameter on the matched fx and syncs the engine', () => {
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater({ kind: 'midi', midiFx: [residue] });
        });

        updateMidiFxParam({ trackId: 'midi-1', fxId: 'fx-1', paramId: 'rate', value: 4 });

        expect(mocks.updatedTrack?.midiFx[0]?.parameterValues).toEqual({ rate: 4 });
        expect(mocks.updateMidiFxParam).toHaveBeenCalledWith('midi-1', 'fx-1', 'rate', 4);
    });

    it('continues when the engine throws (logged, project truth still updated)', () => {
        const logger = makeRuntimeLogger();
        injectDependencies(addMidiFx, { logger });
        mocks.addMidiFxToStrip.mockImplementationOnce(() => {
            throw new Error('engine down');
        });
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater({ kind: 'midi', midiFx: [] });
        });

        // must not rethrow — failure is logged but the project write stands
        expect(addMidiFx('midi-1', 'arp')).toBe(true);
        expect(mocks.updatedTrack?.midiFx).toHaveLength(1);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to add MIDI FX to engine'));
    });

    it('rejects the operation when the track cannot be found', () => {
        mocks.getTrackById.mockReturnValue(null);

        addMidiFx('missing', 'arp');

        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.addMidiFxToStrip).not.toHaveBeenCalled();
    });

    it('rejects addMidiFx, bypassMidiFx, and updateMidiFxParam on non-MIDI tracks (audio, bus, vca) without mutating or calling engine', () => {
        for (const kind of ['audio', 'bus', 'vca'] as const) {
            vi.clearAllMocks();
            mocks.getTrackById.mockReturnValue({ id: `${kind}-1`, kind, midiFx: [residue] });

            expect(addMidiFx(`${kind}-1`, 'arp', 'Arp', { fxId: 'fx-new' })).toBe(false);
            expect(bypassMidiFx(`${kind}-1`, 'fx-1', true)).toBe(false);
            expect(updateMidiFxParam({ trackId: `${kind}-1`, fxId: 'fx-1', paramId: 'rate', value: 0.5 })).toBe(false);

            expect(mocks.updateTrack).not.toHaveBeenCalled();
            expect(mocks.addMidiFxToStrip).not.toHaveBeenCalled();
            expect(mocks.updateMidiFxBypass).not.toHaveBeenCalled();
            expect(mocks.updateMidiFxParam).not.toHaveBeenCalled();
        }
    });

    it('rejects duplicate fxId in addMidiFx without mutating or calling engine', () => {
        expect(addMidiFx('midi-1', 'arp', 'Arp', { fxId: 'fx-1' })).toBe(false);

        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.addMidiFxToStrip).not.toHaveBeenCalled();
    });

    it('rejects bypassMidiFx and updateMidiFxParam for missing fxId or absent deleteParameter without calling updateTrack or engine', () => {
        expect(bypassMidiFx('midi-1', 'missing-fx', true)).toBe(false);
        expect(updateMidiFxParam({ trackId: 'midi-1', fxId: 'missing-fx', paramId: 'rate', value: 0.5 })).toBe(false);
        expect(
            updateMidiFxParam({
                trackId: 'midi-1',
                fxId: 'fx-1',
                paramId: 'rate',
                value: 0.5,
                deleteParameter: true,
            })
        ).toBe(false);

        mocks.getTrackById.mockReturnValue({ id: 'midi-1', kind: 'midi' });
        expect(bypassMidiFx('midi-1', 'fx-1', true)).toBe(false);
        expect(updateMidiFxParam({ trackId: 'midi-1', fxId: 'fx-1', paramId: 'rate', value: 0.5 })).toBe(false);

        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.updateMidiFxBypass).not.toHaveBeenCalled();
        expect(mocks.updateMidiFxParam).not.toHaveBeenCalled();
    });

    it('treats a midi track with no midiFx array as an empty list on removeMidiFx', () => {
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater({ kind: 'midi' } as TestTrack);
        });

        expect(removeMidiFx('midi-1', 'fx-1')).toBe(false);
        expect(mocks.updatedTrack).toEqual({ kind: 'midi', midiFx: [] });
        expect(mocks.removeMidiFxFromStrip).toHaveBeenCalledWith('midi-1', 'fx-1');
    });

    it('leaves sibling fx untouched while flipping the matched fx on bypass and param update', () => {
        // Two fx on one midi track: the map's ternary must keep the sibling fx
        // verbatim while patching only the targeted id.
        const sibling: TestMidiFx = {
            id: 'fx-other',
            name: 'Sibling',
            type: 'arp',
            bypassed: false,
            parameterValues: { existing: 1 },
        };

        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater({ kind: 'midi', midiFx: [sibling, residue] });
        });

        bypassMidiFx('midi-1', 'fx-1', true);
        const afterBypass = mocks.updatedTrack;
        expect(afterBypass?.midiFx[0]).toBe(sibling);
        expect(afterBypass?.midiFx[1]?.bypassed).toBe(true);

        mocks.updateTrack.mockClear();
        mocks.updateMidiFxParam.mockClear();
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater({ kind: 'midi', midiFx: [sibling, residue] });
        });

        updateMidiFxParam({ trackId: 'midi-1', fxId: 'fx-1', paramId: 'rate', value: 5 });
        const afterParam = mocks.updatedTrack;
        expect(afterParam?.midiFx[0]).toBe(sibling);
        expect(afterParam?.midiFx[0]?.parameterValues).toEqual({ existing: 1 });
        expect(afterParam?.midiFx[1]?.parameterValues).toEqual({ rate: 5 });
    });

    it('previewMidiFxParam updates the AudioEngine on eligible MIDI tracks without calling updateTrack', () => {
        expect(previewMidiFxParam({ trackId: 'midi-1', fxId: 'fx-1', paramId: 'rate', value: 0.75 })).toBe(true);

        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.updateMidiFxParam).toHaveBeenCalledWith('midi-1', 'fx-1', 'rate', 0.75);
    });

    it('previewMidiFxParam rejects non-MIDI, missing track, or missing fx without calling updateTrack or engine', () => {
        for (const kind of ['audio', 'bus', 'vca'] as const) {
            vi.clearAllMocks();
            mocks.getTrackById.mockReturnValue({ id: `${kind}-1`, kind, midiFx: [residue] });

            expect(previewMidiFxParam({ trackId: `${kind}-1`, fxId: 'fx-1', paramId: 'rate', value: 0.5 })).toBe(false);
            expect(mocks.updateTrack).not.toHaveBeenCalled();
            expect(mocks.updateMidiFxParam).not.toHaveBeenCalled();
        }

        vi.clearAllMocks();
        mocks.getTrackById.mockReturnValue(null);
        expect(previewMidiFxParam({ trackId: 'missing', fxId: 'fx-1', paramId: 'rate', value: 0.5 })).toBe(false);
        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.updateMidiFxParam).not.toHaveBeenCalled();

        mocks.getTrackById.mockReturnValue(midiTrack);
        expect(previewMidiFxParam({ trackId: 'midi-1', fxId: 'missing-fx', paramId: 'rate', value: 0.5 })).toBe(false);
        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.updateMidiFxParam).not.toHaveBeenCalled();
    });

    it('addMidiFx tolerates engine bypass/param throw, rejects non-integer atIndex, and aborts on concurrent track change', () => {
        const logger = makeRuntimeLogger();
        injectDependencies(addMidiFx, { logger });
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater({ kind: 'midi', midiFx: [] });
        });
        mocks.updateMidiFxBypass.mockImplementationOnce(() => {
            throw new Error('bypass failed');
        });
        mocks.updateMidiFxParam.mockImplementationOnce(() => {
            throw new Error('param failed');
        });

        expect(
            addMidiFx('midi-1', 'arp', 'Arp', {
                fxId: 'fx-new',
                bypassed: true,
                parameterValues: { rate: 0.5 },
            })
        ).toBe(true);
        expect(mocks.updatedTrack?.midiFx[0]).toMatchObject({
            id: 'fx-new',
            bypassed: true,
            parameterValues: { rate: 0.5 },
        });
        expect(mocks.updateMidiFxBypass).toHaveBeenCalledWith('midi-1', 'fx-new', true);
        expect(mocks.updateMidiFxParam).toHaveBeenCalledWith('midi-1', 'fx-new', 'rate', 0.5);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to set MIDI FX bypass in engine'));
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to set MIDI FX parameter in engine'));

        vi.clearAllMocks();
        mocks.getTrackById.mockReturnValue(midiTrack);
        expect(addMidiFx('midi-1', 'arp', 'Arp', { fxId: 'fx-frac', atIndex: 1.5 })).toBe(false);
        expect(addMidiFx('midi-1', 'arp', 'Arp', { fxId: 'fx-nan', parameterValues: { rate: Number.NaN } })).toBe(
            false
        );
        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.addMidiFxToStrip).not.toHaveBeenCalled();

        // Concurrent mutation inside updateTrack: non-MIDI track
        const concurrentAudio: TestTrack = { kind: 'audio', midiFx: [] };
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater(concurrentAudio);
        });
        expect(addMidiFx('midi-1', 'arp', 'Arp', { fxId: 'fx-concurrent-audio' })).toBe(false);
        expect(mocks.updatedTrack).toBe(concurrentAudio);
        expect(mocks.addMidiFxToStrip).not.toHaveBeenCalled();

        // Concurrent mutation inside updateTrack: fxId already present on track
        const concurrentDuplicate: TestTrack = {
            kind: 'midi',
            midiFx: [{ id: 'fx-concurrent-dup', name: 'Arp', type: 'arp', bypassed: false, parameterValues: {} }],
        };
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater(concurrentDuplicate);
        });
        expect(addMidiFx('midi-1', 'arp', 'Arp', { fxId: 'fx-concurrent-dup' })).toBe(false);
        expect(mocks.updatedTrack).toBe(concurrentDuplicate);
        expect(mocks.addMidiFxToStrip).not.toHaveBeenCalled();
    });

    it('updateMidiFxParam handles deleteParameter fallback for unknown fxType/custom param, engine throw, and concurrent non-MIDI change', () => {
        // Custom param not in TRACK_MIDI_FX_PARAMETERS -> uses passed value as engine fallback
        mocks.getTrackById.mockReturnValue({
            id: 'midi-1',
            kind: 'midi',
            midiFx: [{ ...residue, parameterValues: { customParam: 7 } }],
        });
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater({
                kind: 'midi',
                midiFx: [{ ...residue, parameterValues: { customParam: 7 } }],
            });
        });

        expect(
            updateMidiFxParam({
                trackId: 'midi-1',
                fxId: 'fx-1',
                paramId: 'customParam',
                value: 3,
                deleteParameter: true,
            })
        ).toBe(true);
        expect(mocks.updatedTrack?.midiFx[0]?.parameterValues).toEqual({});
        expect(mocks.updateMidiFxParam).toHaveBeenCalledWith('midi-1', 'fx-1', 'customParam', 3);

        // Unknown fxType seen inside updateTrack -> resolveFallback returns passed value
        vi.clearAllMocks();
        mocks.getTrackById.mockReturnValue({
            id: 'midi-1',
            kind: 'midi',
            midiFx: [{ ...residue, parameterValues: { rate: 0.5 } }],
        });
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater({
                kind: 'midi',
                midiFx: [{ ...residue, type: 'unknown-fx', parameterValues: { rate: 0.5 } }],
            });
        });

        expect(
            updateMidiFxParam({
                trackId: 'midi-1',
                fxId: 'fx-1',
                paramId: 'rate',
                value: 0.9,
                deleteParameter: true,
            })
        ).toBe(true);
        expect(mocks.updateMidiFxParam).toHaveBeenCalledWith('midi-1', 'fx-1', 'rate', 0.9);

        // Engine throw is caught, logged, and returns true
        vi.clearAllMocks();
        const logger = makeRuntimeLogger();
        injectDependencies(updateMidiFxParam, { logger });
        mocks.getTrackById.mockReturnValue(midiTrack);
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater({ kind: 'midi', midiFx: [residue] });
        });
        mocks.updateMidiFxParam.mockImplementationOnce(() => {
            throw new Error('engine error');
        });
        expect(updateMidiFxParam({ trackId: 'midi-1', fxId: 'fx-1', paramId: 'rate', value: 0.5 })).toBe(true);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to update MIDI FX param in engine'));

        // Concurrent non-MIDI track inside updateTrack leaves track untouched and returns false without engine sync
        vi.clearAllMocks();
        mocks.getTrackById.mockReturnValue(midiTrack);
        const concurrentAudio: TestTrack = { kind: 'audio', midiFx: [residue] };
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater(concurrentAudio);
        });
        expect(updateMidiFxParam({ trackId: 'midi-1', fxId: 'fx-1', paramId: 'rate', value: 0.5 })).toBe(false);
        expect(mocks.updatedTrack).toBe(concurrentAudio);
        expect(mocks.updateMidiFxParam).not.toHaveBeenCalled();

        // Concurrent missing fxId or missing deleteParameter inside updateTrack returns false without engine sync
        vi.clearAllMocks();
        mocks.getTrackById.mockReturnValue({
            id: 'midi-1',
            kind: 'midi',
            midiFx: [{ ...residue, parameterValues: { rate: 0.5 } }],
        });
        const concurrentMissingFx: TestTrack = { kind: 'midi', midiFx: [] };
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater(concurrentMissingFx);
        });
        expect(updateMidiFxParam({ trackId: 'midi-1', fxId: 'fx-1', paramId: 'rate', value: 0.5 })).toBe(false);
        expect(mocks.updatedTrack).toBe(concurrentMissingFx);
        expect(mocks.updateMidiFxParam).not.toHaveBeenCalled();

        const concurrentMissingParam: TestTrack = {
            kind: 'midi',
            midiFx: [{ ...residue, parameterValues: {} }],
        };
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater(concurrentMissingParam);
        });
        expect(
            updateMidiFxParam({
                trackId: 'midi-1',
                fxId: 'fx-1',
                paramId: 'rate',
                value: 0.5,
                deleteParameter: true,
            })
        ).toBe(false);
        expect(mocks.updatedTrack).toBe(concurrentMissingParam);
        expect(mocks.updateMidiFxParam).not.toHaveBeenCalled();
    });

    it('updateMidiFxParam deleteParameter resolves known parameter fallbacks across arp, velocity, and probability', () => {
        const cases = [
            { fxType: 'arp', paramId: 'rate', stored: 0.75, inputValue: 0.75, expectedFallback: 0.25 },
            { fxType: 'velocity', paramId: 'scale', stored: 0.5, inputValue: 0.5, expectedFallback: 1 },
            { fxType: 'probability', paramId: 'chance', stored: 50, inputValue: 50, expectedFallback: 100 },
        ] as const;

        for (const { fxType, paramId, stored, inputValue, expectedFallback } of cases) {
            vi.clearAllMocks();
            const fx: TestMidiFx = {
                id: 'fx-1',
                name: fxType,
                type: fxType,
                bypassed: false,
                parameterValues: { [paramId]: stored },
            };
            mocks.getTrackById.mockReturnValue({ id: 'midi-1', kind: 'midi', midiFx: [fx] });
            mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
                mocks.updatedTrack = updater({ kind: 'midi', midiFx: [fx] });
            });

            expect(
                updateMidiFxParam({
                    trackId: 'midi-1',
                    fxId: 'fx-1',
                    paramId,
                    value: inputValue,
                    deleteParameter: true,
                })
            ).toBe(true);
            expect(mocks.updatedTrack?.midiFx[0]?.parameterValues).toEqual({});
            expect(mocks.updateMidiFxParam).toHaveBeenCalledWith('midi-1', 'fx-1', paramId, expectedFallback);
        }
    });

    it('bypassMidiFx and removeMidiFx log engine throws via DI logger and bypassMidiFx aborts on concurrent track change', () => {
        const logger = makeRuntimeLogger();
        injectDependencies(bypassMidiFx, { logger });
        mocks.getTrackById.mockReturnValue(midiTrack);
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater({ kind: 'midi', midiFx: [residue] });
        });
        mocks.updateMidiFxBypass.mockImplementationOnce(() => {
            throw new Error('bypass engine error');
        });
        expect(bypassMidiFx('midi-1', 'fx-1', true)).toBe(true);
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to bypass MIDI FX in engine'));

        vi.clearAllMocks();
        const removeLogger = makeRuntimeLogger();
        injectDependencies(removeMidiFx, { logger: removeLogger });
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater({ kind: 'midi', midiFx: [residue] });
        });
        mocks.removeMidiFxFromStrip.mockImplementationOnce(() => {
            throw new Error('remove engine error');
        });
        expect(removeMidiFx('midi-1', 'fx-1')).toBe(true);
        expect(removeLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to remove MIDI FX from engine'));

        // Concurrent non-MIDI track or missing fxId inside updateTrack for bypassMidiFx
        vi.clearAllMocks();
        mocks.getTrackById.mockReturnValue(midiTrack);
        const concurrentAudio: TestTrack = { kind: 'audio', midiFx: [residue] };
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater(concurrentAudio);
        });
        expect(bypassMidiFx('midi-1', 'fx-1', true)).toBe(false);
        expect(mocks.updatedTrack).toBe(concurrentAudio);
        expect(mocks.updateMidiFxBypass).not.toHaveBeenCalled();

        const concurrentMissingFx: TestTrack = { kind: 'midi', midiFx: [] };
        mocks.updateTrack.mockImplementation((_trackId: string, updater: (track: TestTrack) => TestTrack) => {
            mocks.updatedTrack = updater(concurrentMissingFx);
        });
        expect(bypassMidiFx('midi-1', 'fx-1', true)).toBe(false);
        expect(mocks.updatedTrack).toBe(concurrentMissingFx);
        expect(mocks.updateMidiFxBypass).not.toHaveBeenCalled();
    });
});
