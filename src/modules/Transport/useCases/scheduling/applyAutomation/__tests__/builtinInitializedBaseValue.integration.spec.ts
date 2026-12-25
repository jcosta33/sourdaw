import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { defaultTrackState, type Track } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { initEngineDeviceCollaborators, readAudioEngine } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { AUTOMATION_SLEW_ALPHA } from '#/utils/automationSlew';

import { defaultTransportState, transportStore } from '../../../../stores/transportStore';
import { tempoMapStore } from '../../../../stores/tempoMapStore';
import { applyAutomation } from '../applyAutomation';

registerDeviceEnginePorts();

const TRACK_ID = 'space-bus';
const DEVICE_ID = 'dutch-oven-1';
const PARAM_ID = 'decay_eq_2';
const TARGET_ID = `${DEVICE_ID}:${PARAM_ID}`;

function makeDutchOvenTrack(parameterValues: Record<string, number>): Track {
    return {
        ...createTrack({ id: TRACK_ID, name: 'Space Bus', kind: 'bus' }),
        automationMode: 'read',
        devices: [
            {
                id: DEVICE_ID,
                name: 'Proof Chamber',
                type: 'dutch-oven',
                bypassed: false,
                parameterValues,
            },
        ],
    };
}

describe('built-in automation with initialized base value', () => {
    beforeEach(() => {
        fillAudioEngineToken();
        Object.assign(readAudioEngine().context, createMockAudioContext());
        initEngineDeviceCollaborators();
        tempoMapStore.set({ changes: [{ id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' }] });
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120 });
        automationStore.set({
            lanes: [
                {
                    id: 'lane-decay-eq-2',
                    trackId: TRACK_ID,
                    parameterId: TARGET_ID,
                    parameterName: 'Proof Chamber: Decay EQ Mid',
                    points: [
                        { id: 'p1', beat: 0, value: 0.5, curve: 'step', tension: 0 },
                        { id: 'p2', beat: 2, value: 2.5, curve: 'step', tension: 0 },
                    ],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0.25,
                    maxValue: 4,
                },
            ],
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        readAudioEngine().setUseCaseDeviceCollaborators(null);
        setTrackStoreState(structuredClone(defaultTrackState));
        automationStore.set({ lanes: [] });
    });

    it('refuses missing decay_eq_2, then drives applyAutomation and restores the initialized base value when disabled', () => {
        const updateSpy = vi.spyOn(readAudioEngine(), 'updateDeviceParam');

        // Missing key: applyAutomation deliberately refuses to drive decay_eq_2
        setTrackStoreState({ ...defaultTrackState, tracks: [makeDutchOvenTrack({ mix: 1 })] });
        applyAutomation(0);
        expect(updateSpy).not.toHaveBeenCalled();

        // Initialized key: applyAutomation drives decay_eq_2 with slew
        const track = makeDutchOvenTrack({ mix: 1, [PARAM_ID]: 1 });
        setTrackStoreState({ ...defaultTrackState, tracks: [track] });

        applyAutomation(0);
        expect(updateSpy).toHaveBeenCalledWith(TRACK_ID, DEVICE_ID, PARAM_ID, 0.5);

        updateSpy.mockClear();
        applyAutomation(2);
        const firstSlewedValue = 0.5 + AUTOMATION_SLEW_ALPHA * (2.5 - 0.5);
        expect(updateSpy).toHaveBeenCalledWith(TRACK_ID, DEVICE_ID, PARAM_ID, firstSlewedValue);

        // Disabling the driven lane transitions applyAutomation to restore base value 1
        updateSpy.mockClear();
        const lane = automationStore.value!.lanes[0]!;
        automationStore.set({ lanes: [{ ...lane, enabled: false }] });
        applyAutomation(3);
        expect(updateSpy).toHaveBeenCalledWith(TRACK_ID, DEVICE_ID, PARAM_ID, 1);
    });
});
