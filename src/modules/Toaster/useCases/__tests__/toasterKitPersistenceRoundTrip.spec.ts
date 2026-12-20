import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { defaultTrackState, sanitizeTrackSnapshot, trackStore, type Track } from '#/modules/Arrangement/stores';
import { getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';

import { createDefaultKit } from '../../models/ToasterKit';
import { fromToasterKitState, toToasterKitState } from '../../models/ToasterKitState';
import { registerToasterDevice, toasterStore, toggleStep, updatePad } from '../../stores/toasterStore';
import { enter16Levels } from '../enter16Levels';
import { exit16Levels } from '../exit16Levels';
import { getStoredDrumVoiceMetadata } from '../getStoredDrumVoiceMetadata';
import { getToasterPresetDeviceState } from '../getToasterPresetDeviceState';
import { hydrateToasterKitFromProject } from '../hydrateToasterKitFromProject';
import { initToasterKitPersistence } from '../initToasterKitPersistence';
import { projectToasterKitToNativePatch } from '../projectToasterKitToNativePatch';
import { trigger16Level } from '../trigger16Level';

const audio = vi.hoisted(() => ({ noteOn: vi.fn(), scheduleHit: vi.fn() }));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    ensureTrackStrip: () => ({
        deviceNodes: [
            {
                deviceId: 'toaster-1',
                toasterControls: { ready: true, noteOn: audio.noteOn, scheduleHit: audio.scheduleHit },
            },
        ],
    }),
}));

const DEVICE_ID = 'toaster-1';

// Built through the projection rather than a `Track` literal, so the fixture is a
// track the document could actually produce — and so this spec stays on the
// Arrangement contract barrel instead of reaching into its models.
function makeToasterTracks(deviceState?: ReturnType<typeof toToasterKitState>): Track[] {
    const device: Track['devices'][number] = {
        id: DEVICE_ID,
        name: 'Toaster',
        type: 'toaster',
        bypassed: false,
        parameterValues: { masterGain: 1 },
    };
    if (deviceState !== undefined) {
        device.deviceState = deviceState;
    }

    return sanitizeTrackSnapshot({
        tracks: [
            {
                id: 'track-1',
                name: 'Drums',
                kind: 'midi',
                devices: [device],
            },
        ],
        selectedTrackId: null,
    }).tracks;
}

function reloadKit(tracks: Track[]) {
    const projected = sanitizeTrackSnapshot({ ...defaultTrackState, tracks });
    const device = projected.tracks[0]?.devices[0];
    if (!device) {
        throw new Error('Expected Toaster in restored project');
    }
    trackStore.set({ ...defaultTrackState, tracks: projected.tracks });
    toasterStore.set({});
    registerToasterDevice(DEVICE_ID, hydrateToasterKitFromProject(DEVICE_ID) ?? undefined);
    return { device, kit: toasterStore.value?.[DEVICE_ID]?.kit };
}

/**
 * A Toaster kit is not numeric leaves: it carries 16 pads with names, colours and
 * mute/solo booleans plus an array of step patterns. `parameterValues` can hold none
 * of that, so the kit rides a device-state chunk instead.
 *
 * This is the round trip the product needs, through the real write path: edit the kit
 * the way the panel does, let the persistence subscriber mirror it into project truth
 * through `executeAppAction`, project the document the way a reload does, and rebuild
 * the kit from what came back.
 *
 * The projection step is what makes this a real test rather than a store echo.
 * `sanitizeTrackSnapshot` is the exact function the CRDT hydrate and the file-import
 * restore both run through, and it rebuilds devices field by field from a whitelist —
 * so a field it does not carry is a field that does not survive a reload, no matter
 * what the store held a moment earlier.
 */
describe('Toaster kit persistence round trip', () => {
    let stopPersistence: () => void;

    beforeEach(async () => {
        audio.noteOn.mockClear();
        audio.scheduleHit.mockClear();
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        trackStore.set({ ...defaultTrackState, tracks: makeToasterTracks() });
        toasterStore.set({});
        stopPersistence = initToasterKitPersistence();
        registerToasterDevice(DEVICE_ID, hydrateToasterKitFromProject(DEVICE_ID) ?? undefined);
        await Promise.resolve();
    });

    afterEach(() => {
        exit16Levels(DEVICE_ID);
        stopPersistence();
    });

    it.each([
        ['tune', 'tune', -21],
        ['decay', 'decay', 1 / 16],
        ['filter', 'filterCutoff', 20 * 1000 ** (1 / 16)],
    ] as const)('preserves authored and saved pad values when playing %s levels', async (target, name, value) => {
        updatePad(DEVICE_ID, 0, { tune: 3, decay: 0.43, filterCutoff: 4200 });
        await Promise.resolve();
        const pad = toasterStore.value?.[DEVICE_ID]?.kit.pads[0];
        const device = trackStore.value?.tracks[0]?.devices[0];
        if (!pad || !device) {
            throw new Error('Expected authored pad and device');
        }
        const authoredPad = structuredClone(pad);
        const authoredState = structuredClone(device.deviceState);
        expect(fromToasterKitState(authoredState).pads[0]).toMatchObject({ tune: 3, decay: 0.43, filterCutoff: 4200 });

        enter16Levels(DEVICE_ID, 0, target);
        trigger16Level(0, DEVICE_ID);
        await Promise.resolve();

        expect(audio.scheduleHit).toHaveBeenCalledWith(
            expect.objectContaining({ pad: 0, velocity: 127, sampleFrame: 0, padParams: [{ name, value }] })
        );
        expect.soft(toasterStore.value?.[DEVICE_ID]?.kit.pads[0]).toEqual(authoredPad);
        expect.soft(trackStore.value?.tracks[0]?.devices[0]?.deviceState).toEqual(authoredState);

        updatePad(DEVICE_ID, 0, { name: 'Edited during performance' });
        await Promise.resolve();
        exit16Levels(DEVICE_ID);
        const tracks = trackStore.value?.tracks;
        if (!tracks) {
            throw new Error('Expected saved tracks');
        }
        const { kit: reloaded } = reloadKit(tracks);
        expect(reloaded?.pads[0]).toEqual({ ...authoredPad, name: 'Edited during performance' });
    });

    it('carries an edited pattern step, pad name and pad mute through a project reload', async () => {
        // Edit the kit the way the panel does — the panel calls these store mutators
        // directly, so this is the path a real step toggle and mute click take.
        toggleStep(DEVICE_ID, 3, 5);
        updatePad(DEVICE_ID, 3, { muted: true, name: 'Rimshot' });
        await Promise.resolve();

        // Reload: project the document, then rebuild the session from it alone.
        const { kit: reloaded } = reloadKit(trackStore.value?.tracks ?? []);
        const activePattern = reloaded?.patterns.find((pattern) => pattern.id === reloaded.activePatternId);

        expect(activePattern?.tracks[3]?.steps[5]?.active).toBe(true);
        expect(reloaded?.pads[3]?.name).toBe('Rimshot');
        expect(reloaded?.pads[3]?.muted).toBe(true);
        // A step the user never touched must come back off, or "survives a reload"
        // would also be satisfied by a projection that turned everything on.
        expect(activePattern?.tracks[3]?.steps[4]?.active).toBe(false);
        expect(reloaded?.pads[2]?.muted).toBe(false);
    });

    it.each([
        ['acoustic-bread', { pad0_base_freq: 61, pad1_snappy: 0.78 }],
        ['jazz-brush', { pad0_base_freq: 72 }],
    ] as const)('reloads %s with the FM hat articulations and choke group', (presetId, voicing) => {
        const chunk = getToasterPresetDeviceState(presetId);
        if (!chunk) {
            throw new Error('Expected factory kit');
        }
        const { device, kit } = reloadKit(makeToasterTracks(chunk));

        expect(device.deviceState).toEqual(chunk);
        expect(kit?.pads.slice(2, 4).map((pad) => pad.engineType)).toEqual(['hihat-fm-closed', 'hihat-fm-open']);
        expect(projectToasterKitToNativePatch({ deviceState: device.deviceState })).toMatchObject({
            ...voicing,
            pad2_engine_type: 2,
            pad2_open: 0,
            pad2_choke_group: 1,
            pad3_engine_type: 2,
            pad3_open: 1,
            pad3_choke_group: 1,
        });
        expect(getStoredDrumVoiceMetadata(device.deviceState)).toMatchObject({
            status: 'known',
            voices: expect.arrayContaining([
                { pitch: 38, family: 'hi-hat' },
                { pitch: 39, family: 'hi-hat' },
            ]),
        });
    });

    it('reloads the blend, bit depth and rate selected with Crusty Lo-Fi', () => {
        const chunk = getToasterPresetDeviceState('lofi-crust');
        if (!chunk) {
            throw new Error('Expected Crusty Lo-Fi factory kit');
        }
        const { device, kit } = reloadKit(makeToasterTracks(chunk));
        expect(device.deviceState).toEqual(chunk);
        expect(kit).toMatchObject({ lofiBits: 14, lofiRate: 30000, lofiMix: 0.38 });
        expect(projectToasterKitToNativePatch({ deviceState: device.deviceState })).toMatchObject({
            lofi_bits: 14,
            lofi_rate: 30000,
            lofi_mix: 0.38,
        });
    });

    it('reloads a previously saved Sourdough Acoustic by its stored sound and pattern', () => {
        const oldKit = { ...createDefaultKit(), name: 'Sourdough Acoustic' };
        oldKit.pads[2] = { ...oldKit.pads[2]!, name: 'CH', decay: 0.15 };
        oldKit.pads[3] = { ...oldKit.pads[3]!, name: 'OH', decay: 0.6, volume: 0.58 };
        oldKit.patterns[0]!.tracks[2]!.steps[5] = { ...oldKit.patterns[0]!.tracks[2]!.steps[5]!, active: true };
        const { device, kit } = reloadKit(makeToasterTracks(toToasterKitState(oldKit)));

        expect(kit).toEqual(oldKit);
        expect(projectToasterKitToNativePatch({ deviceState: device.deviceState })).toMatchObject({
            pad2_engine_type: 16,
            pad2_open: 0,
            pad3_engine_type: 16,
            pad3_open: 1,
            pad3_volume: 0.58,
        });
    });

    it('uses dry legacy defaults for absent fields in a saved Crusty Lo-Fi and for an absent chunk', () => {
        const sparse = { version: 1, data: { kit: { name: 'Crusty Lo-Fi', reverbMix: 0.25 } } };
        const restored = reloadKit(makeToasterTracks(sparse));
        expect(restored.kit).toEqual({ ...createDefaultKit(), name: 'Crusty Lo-Fi', reverbMix: 0.25 });
        expect(projectToasterKitToNativePatch({ deviceState: restored.device.deviceState })).toMatchObject({
            lofi_bits: 16,
            lofi_rate: 44100,
            lofi_mix: 0,
        });

        const absent = reloadKit(makeToasterTracks());
        expect(absent.device).not.toHaveProperty('deviceState');
        expect(absent.kit).toEqual(createDefaultKit());
    });
});
