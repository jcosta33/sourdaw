import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type GrandBoulePersistedState, toGrandBouleDeviceState } from '../../models/GrandBouleDeviceState';
import { type GrandBouleMorphState } from '../../models/GrandBouleMorphState';
import { createNeutralPresetParameters } from '../../models/GrandBoulePreset';
import { projectGrandBouleMorphState } from '../../models/ProjectGrandBouleMorphState';
import {
    createGrandBouleStore,
    createDefaultGrandBouleState,
    resetGrandBouleStores,
} from '../../stores/grandBouleStore';
import { captureOfflineGrandBoule } from '../captureOfflineGrandBoule';
import { prepareOfflineGrandBoule } from '../prepareOfflineGrandBoule';

const NEUTRAL_PARAMETERS = createNeutralPresetParameters();

function persisted(morph: GrandBouleMorphState): GrandBoulePersistedState {
    return { morph, temperament: 0, parameters: NEUTRAL_PARAMETERS };
}

describe('prepareOfflineGrandBoule', () => {
    beforeEach(() => {
        resetGrandBouleStores();
    });

    it('keeps captured calibration independent of a replaced same-id store', () => {
        const morph = {
            modelA: 'mellow-grand',
            modelB: 'singing-grand',
            morphPosition: 0.4,
            layerBalance: 0.2,
            enabled: true,
        };
        const original = createDefaultGrandBouleState();
        original.midiCalibration.sustainThreshold = 0.61;
        original.midiCalibration.ccSmoothingMs = 41;
        createGrandBouleStore('same-id').set(original);
        const captured = captureOfflineGrandBoule({
            deviceId: 'same-id',
            deviceState: toGrandBouleDeviceState(persisted(morph)),
        });
        original.midiCalibration.sustainThreshold = 0.02;
        createGrandBouleStore('same-id').set(createDefaultGrandBouleState());
        const postMessage = vi.fn();

        prepareOfflineGrandBoule({
            deviceId: 'same-id',
            deviceState: undefined,
            port: { postMessage } as unknown as MessagePort,
            captured,
        });

        expect(postMessage).toHaveBeenCalledWith({ type: 'param', name: 'sustain_threshold', value: 0.61 });
        expect(postMessage).toHaveBeenCalledWith({ type: 'param', name: 'cc_smoothing_ms', value: 41 });
        for (const parameter of projectGrandBouleMorphState(morph)) {
            expect(postMessage).toHaveBeenCalledWith({ type: 'param', ...parameter });
        }
    });

    it('keeps each captured session voicing independent and excludes it from project-only and absent stores', () => {
        const first = createDefaultGrandBouleState();
        first.config.stretchAmount = 0;
        first.config.attackBite = 0.3;
        const second = createDefaultGrandBouleState();
        second.config.stretchAmount = 1.5;
        second.config.attackBite = 0;
        createGrandBouleStore('session-first').set(first);
        createGrandBouleStore('session-second').set(second);
        const firstCapture = captureOfflineGrandBoule({ deviceId: 'session-first', deviceState: undefined });
        const secondCapture = captureOfflineGrandBoule({ deviceId: 'session-second', deviceState: undefined });
        const projectCapture = captureOfflineGrandBoule({
            deviceId: 'session-first',
            deviceState: undefined,
            projectOnly: true,
        });
        const absentCapture = captureOfflineGrandBoule({ deviceId: 'session-absent', deviceState: undefined });
        first.config.attackBite = 2;
        second.config.stretchAmount = 0;
        createGrandBouleStore('session-first').set(createDefaultGrandBouleState());
        createGrandBouleStore('session-second').set(createDefaultGrandBouleState());

        function messages(deviceId: string, captured: ReturnType<typeof captureOfflineGrandBoule>) {
            const postMessage = vi.fn();
            prepareOfflineGrandBoule({
                deviceId,
                deviceState: undefined,
                port: { postMessage } as unknown as MessagePort,
                captured,
            });
            return postMessage.mock.calls
                .map(([message]) => message)
                .filter((message) => message.name === 'stretch_amount' || message.name === 'attack_bite');
        }
        expect(messages('session-first', firstCapture)).toEqual([
            { type: 'param', name: 'stretch_amount', value: 0 },
            { type: 'param', name: 'attack_bite', value: 0.3 },
        ]);
        expect(messages('session-second', secondCapture)).toEqual([
            { type: 'param', name: 'stretch_amount', value: 1.5 },
            { type: 'param', name: 'attack_bite', value: 0 },
        ]);
        expect(messages('session-first', projectCapture)).toEqual([]);
        expect(messages('session-absent', absentCapture)).toEqual([]);
    });

    it('captures explicit calibration without writing the live store and preserves explicit absence', () => {
        const state = createDefaultGrandBouleState();
        createGrandBouleStore('same-id').set(state);
        const before = structuredClone(createGrandBouleStore('same-id').value);
        const calibration = { sustain_threshold: 0.49, cc_smoothing_ms: 33 };
        const alternate = captureOfflineGrandBoule({ deviceId: 'same-id', deviceState: undefined, calibration });
        const absent = captureOfflineGrandBoule({ deviceId: 'same-id', deviceState: undefined, calibration: null });
        calibration.sustain_threshold = 0.03;
        const postMessage = vi.fn();

        prepareOfflineGrandBoule({
            deviceId: 'same-id',
            deviceState: undefined,
            port: { postMessage } as unknown as MessagePort,
            captured: alternate,
        });
        expect(postMessage).toHaveBeenCalledWith({ type: 'param', name: 'sustain_threshold', value: 0.49 });
        postMessage.mockClear();
        prepareOfflineGrandBoule({
            deviceId: 'same-id',
            deviceState: undefined,
            port: { postMessage } as unknown as MessagePort,
            captured: absent,
        });
        expect(postMessage.mock.calls.map(([message]) => message.name)).not.toContain('sustain_threshold');
        expect(createGrandBouleStore('same-id').value).toEqual(before);
    });

    it('projects the immutable render snapshot when live project state differs', () => {
        const snapshotMorph = {
            modelA: 'mellow-grand',
            modelB: 'singing-grand',
            morphPosition: 0.4,
            layerBalance: 0.2,
            enabled: true,
        };
        const liveMorph = { ...snapshotMorph, morphPosition: 0.9, layerBalance: -0.7 };
        const postMessage = vi.fn();

        prepareOfflineGrandBoule({
            deviceId: 'grand-boule-offline-no-store',
            deviceState: toGrandBouleDeviceState(persisted(snapshotMorph)),
            port: { postMessage } as unknown as MessagePort,
        });

        const posted = postMessage.mock.calls.map(([message]) => message);
        // The persisted chunk also carries the default voicing, so the posts
        // continue past the morph ones with temperament 0 and the neutral
        // preset — the capture's project-truth fallback, not a live store.
        expect(posted).toEqual([
            ...projectGrandBouleMorphState(snapshotMorph).map((parameter) => ({ type: 'param', ...parameter })),
            { type: 'temperament', index: 0 },
            { type: 'param', name: 'hammer_hardness', value: NEUTRAL_PARAMETERS.hammerHardness },
            { type: 'param', name: 'tone_tilt', value: NEUTRAL_PARAMETERS.toneTilt },
            { type: 'param', name: 'stereo_width', value: NEUTRAL_PARAMETERS.stereoWidth },
            { type: 'param', name: 'velocity_curve', value: NEUTRAL_PARAMETERS.velocityCurve },
        ]);
        expect(posted).not.toEqual(
            projectGrandBouleMorphState(liveMorph).map((parameter) => ({ type: 'param', ...parameter }))
        );
    });

    it('posts the store temperament and preset voicing after the morph ones', () => {
        const deviceId = 'grand-boule-offline-voiced';
        const state = createDefaultGrandBouleState();
        createGrandBouleStore(deviceId).set({
            ...state,
            temperament: 2,
            parameters: { hammerHardness: 0.4, velocityCurve: 0.85, stereoWidth: 0.7, toneTilt: 0.35 },
        });
        const morph = {
            modelA: 'mellow-grand',
            modelB: 'singing-grand',
            morphPosition: 0.4,
            layerBalance: 0.2,
            enabled: true,
        };
        const postMessage = vi.fn();

        prepareOfflineGrandBoule({
            deviceId,
            deviceState: toGrandBouleDeviceState(persisted(morph)),
            port: { postMessage } as unknown as MessagePort,
        });

        expect(postMessage).toHaveBeenCalledWith({ type: 'temperament', index: 2 });
        expect(postMessage).toHaveBeenCalledWith({ type: 'param', name: 'hammer_hardness', value: 0.4 });
        expect(postMessage).toHaveBeenCalledWith({ type: 'param', name: 'tone_tilt', value: 0.35 });
        expect(postMessage).toHaveBeenCalledWith({ type: 'param', name: 'stereo_width', value: 0.7 });
        expect(postMessage).toHaveBeenCalledWith({ type: 'param', name: 'velocity_curve', value: 0.85 });
    });

    it('posts the calibration params after the morph ones for a calibrated store', () => {
        const deviceId = 'grand-boule-offline-calibrated';
        const state = createDefaultGrandBouleState();
        createGrandBouleStore(deviceId).set({
            ...state,
            config: { ...state.config, stretchAmount: 0, attackBite: 0.4 },
            midiCalibration: { ...state.midiCalibration, sustainThreshold: 0.6, ccSmoothingMs: 40 },
        });
        const morph = {
            modelA: 'mellow-grand',
            modelB: 'singing-grand',
            morphPosition: 0.4,
            layerBalance: 0.2,
            enabled: true,
        };
        const postMessage = vi.fn();

        prepareOfflineGrandBoule({
            deviceId,
            deviceState: toGrandBouleDeviceState(persisted(morph)),
            port: { postMessage } as unknown as MessagePort,
        });

        const posted = postMessage.mock.calls.map(([message]) => message);
        const morphMessages = projectGrandBouleMorphState(morph).map((parameter) => ({ type: 'param', ...parameter }));
        expect(posted).toEqual([
            ...morphMessages,
            { type: 'temperament', index: 0 },
            { type: 'param', name: 'hammer_hardness', value: NEUTRAL_PARAMETERS.hammerHardness },
            { type: 'param', name: 'tone_tilt', value: NEUTRAL_PARAMETERS.toneTilt },
            { type: 'param', name: 'stereo_width', value: NEUTRAL_PARAMETERS.stereoWidth },
            { type: 'param', name: 'velocity_curve', value: NEUTRAL_PARAMETERS.velocityCurve },
            { type: 'param', name: 'stretch_amount', value: 0 },
            { type: 'param', name: 'attack_bite', value: 0.4 },
            { type: 'param', name: 'sustain_threshold', value: 0.6 },
            { type: 'param', name: 'cc_smoothing_ms', value: 40 },
        ]);
    });

    it('posts no calibration params for a device with no store', () => {
        const morph = {
            modelA: 'mellow-grand',
            modelB: 'singing-grand',
            morphPosition: 0.4,
            layerBalance: 0.2,
            enabled: true,
        };
        const postMessage = vi.fn();

        prepareOfflineGrandBoule({
            deviceId: 'grand-boule-offline-untouched',
            deviceState: toGrandBouleDeviceState(persisted(morph)),
            port: { postMessage } as unknown as MessagePort,
        });

        const posted = postMessage.mock.calls.map(([message]) => message);
        expect(posted).toEqual([
            ...projectGrandBouleMorphState(morph).map((parameter) => ({ type: 'param', ...parameter })),
            { type: 'temperament', index: 0 },
            { type: 'param', name: 'hammer_hardness', value: NEUTRAL_PARAMETERS.hammerHardness },
            { type: 'param', name: 'tone_tilt', value: NEUTRAL_PARAMETERS.toneTilt },
            { type: 'param', name: 'stereo_width', value: NEUTRAL_PARAMETERS.stereoWidth },
            { type: 'param', name: 'velocity_curve', value: NEUTRAL_PARAMETERS.velocityCurve },
        ]);
    });
});
