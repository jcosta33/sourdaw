import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createStore } from '#/infra/store/createStore';

const mocks = vi.hoisted(() => ({
    isDeviceCarriedByNativeSession: vi.fn(() => false),
    startNativeGrandBoulePreviewNote: vi.fn(),
    sendNativeLiveMidiControl: vi.fn(async () => true),
    writeNativeBuiltinParameters: vi.fn(),
    stripAvailable: true,
    otherSetParam: vi.fn(),
    controls: {
        ready: true,
        noteOn: vi.fn(),
        startPreviewNote: vi.fn(),
        noteOff: vi.fn(),
        noteOnMidi2: vi.fn(),
        setParam: vi.fn(),
        setSustain: vi.fn(),
        setUnaCorda: vi.fn(),
        setSostenuto: vi.fn(),
        setTemperament: vi.fn(),
        allNotesOff: vi.fn(),
    },
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    getAllTracks: () => [{ id: 'track-1', devices: [{ id: 'grand-1' }, { id: 'grand-2' }] }],
}));
vi.mock('#/modules/AudioEngine/useCases', () => {
    const getStrip = () => {
        if (!mocks.stripAvailable) {
            return undefined;
        }
        return {
            deviceNodes: [
                { deviceId: 'grand-2', grandBouleControls: { ...mocks.controls, setParam: mocks.otherSetParam } },
                { deviceId: 'grand-1', grandBouleControls: mocks.controls },
            ],
            analyserNode: null,
        };
    };
    return {
        ensureTrackStrip: getStrip,
        getTrackStrip: getStrip,
        getAudioSampleRate: () => 48_000,
        isDeviceCarriedByNativeSession: mocks.isDeviceCarriedByNativeSession,
        startNativeGrandBoulePreviewNote: mocks.startNativeGrandBoulePreviewNote,
        sendNativeLiveMidiControl: mocks.sendNativeLiveMidiControl,
        writeNativeBuiltinParameters: mocks.writeNativeBuiltinParameters,
    };
});
import { createDefaultMidiCalibration } from '../../models/GrandBouleMidiCalibration';
import { createDefaultGrandBouleState, createGrandBouleStore } from '../../stores/grandBouleStore';
import { applyGrandBouleMorphState } from '../applyGrandBouleMorphState';
import { resolveGrandBouleEngine } from '../resolveGrandBouleEngine';
import { setGrandBouleAttackBite } from '../setGrandBouleAttackBite';
import { setGrandBouleStretchAmount } from '../setGrandBouleStretchAmount';
import { startGrandBoulePreviewNote } from '../startGrandBoulePreviewNote';

describe('resolveGrandBouleEngine', () => {
    beforeEach(() => {
        mocks.isDeviceCarriedByNativeSession.mockReset().mockReturnValue(false);
        mocks.startNativeGrandBoulePreviewNote.mockReset();
        mocks.controls.ready = true;
        mocks.stripAvailable = true;
        mocks.otherSetParam.mockClear();
        mocks.controls.noteOn.mockClear();
        mocks.controls.startPreviewNote.mockReset();
        mocks.sendNativeLiveMidiControl.mockClear();
        mocks.writeNativeBuiltinParameters.mockClear();
        mocks.controls.setParam.mockClear();
        mocks.controls.setSustain.mockClear();
        mocks.controls.setSostenuto.mockClear();
        mocks.controls.setUnaCorda.mockClear();
    });

    it('resolves the addressed ready controls without mutating project or session state', () => {
        const engine = resolveGrandBouleEngine({ deviceId: 'grand-1' });

        engine.setParam({ name: 'tone_color', value: 0.2 });
        expect(mocks.controls.setParam).toHaveBeenCalledWith('tone_color', 0.2);
    });

    it.each(['ready controls', 'absent strip', 'unready controls'] as const)(
        'sends clamped session voicing to the addressed native piano with %s',
        (condition) => {
            mocks.stripAvailable = condition !== 'absent strip';
            mocks.controls.ready = condition !== 'unready controls';
            const engine = resolveGrandBouleEngine({ deviceId: 'grand-1' });
            const store = createGrandBouleStore('grand-1');

            setGrandBouleStretchAmount({ engine, store, amount: 3 });
            setGrandBouleAttackBite({ engine, store, amount: 0.4 });
            setGrandBouleStretchAmount({ engine, store, amount: -1 });
            setGrandBouleAttackBite({ engine, store, amount: 0 });

            const writes = [
                ['track-1', 'grand-1', { stretch_amount: 2 }],
                ['track-1', 'grand-1', { attack_bite: 0.4 }],
                ['track-1', 'grand-1', { stretch_amount: 0 }],
                ['track-1', 'grand-1', { attack_bite: 0 }],
            ];
            expect(mocks.writeNativeBuiltinParameters.mock.calls).toEqual(writes);
            expect(mocks.otherSetParam).not.toHaveBeenCalled();
            const expectedWebCalls = {
                'ready controls': [
                    ['stretch_amount', 2],
                    ['attack_bite', 0.4],
                    ['stretch_amount', 0],
                    ['attack_bite', 0],
                ],
                'absent strip': [],
                'unready controls': [],
            };
            expect(mocks.controls.setParam.mock.calls).toEqual(expectedWebCalls[condition]);
        }
    );

    it('does not send session voicing for an unknown device or accept NaN', () => {
        const unknown = resolveGrandBouleEngine({ deviceId: 'no-such-device' });
        const engine = resolveGrandBouleEngine({ deviceId: 'grand-1' });
        const store = createGrandBouleStore('grand-1');
        const before = store.value;

        setGrandBouleStretchAmount({ engine: unknown, store, amount: 0.5 });
        expect(mocks.writeNativeBuiltinParameters).not.toHaveBeenCalled();
        const afterUnknown = store.value;
        setGrandBouleStretchAmount({ engine, store, amount: NaN });
        setGrandBouleAttackBite({ engine, store, amount: NaN });

        expect(before).not.toBe(afterUnknown);
        expect(store.value).toBe(afterUnknown);
        expect(mocks.controls.setParam).not.toHaveBeenCalled();
        expect(mocks.writeNativeBuiltinParameters).not.toHaveBeenCalled();
    });

    it('projects a morph onto the addressed web and native piano', () => {
        const engine = resolveGrandBouleEngine({ deviceId: 'grand-1' });
        const morph = {
            modelA: 'balanced-grand',
            modelB: 'clear-grand',
            morphPosition: 1,
            layerBalance: 0,
            enabled: true,
        };
        const expected = {
            hammer_hardness_scale: 1.34,
            hammer_mass_scale: 0.82,
            soundboard_brightness: 0.78,
            sympathetic_level: 0.36,
            body_resonance: 0.42,
            tone_color: 0.56,
        };

        expect(applyGrandBouleMorphState(engine, morph)).toBe(true);

        expect(mocks.controls.setParam.mock.calls).toEqual(Object.entries(expected));
        expect(mocks.otherSetParam).not.toHaveBeenCalled();
        expect(mocks.writeNativeBuiltinParameters).toHaveBeenCalledExactlyOnceWith('track-1', 'grand-1', expected);
    });

    it.each(['absent strip', 'unready controls'])('projects a morph to native with %s', (condition) => {
        mocks.stripAvailable = condition !== 'absent strip';
        mocks.controls.ready = false;
        const engine = resolveGrandBouleEngine({ deviceId: 'grand-1' });

        expect(
            applyGrandBouleMorphState(engine, {
                modelA: 'balanced-grand',
                modelB: 'clear-grand',
                morphPosition: 1,
                layerBalance: 0,
                enabled: true,
            })
        ).toBe(true);

        expect(mocks.controls.setParam).not.toHaveBeenCalled();
        expect(mocks.writeNativeBuiltinParameters).toHaveBeenCalledExactlyOnceWith('track-1', 'grand-1', {
            hammer_hardness_scale: 1.34,
            hammer_mass_scale: 0.82,
            soundboard_brightness: 0.78,
            sympathetic_level: 0.36,
            body_resonance: 0.42,
            tone_color: 0.56,
        });
    });

    it('writes saved preset voicing to native when the strip is absent', () => {
        mocks.stripAvailable = false;
        const engine = resolveGrandBouleEngine({ deviceId: 'grand-1' });

        engine.setPresetVoicing({ hammerHardness: -0.35, toneTilt: -0.3, stereoWidth: 0.45, velocityCurve: 1.2 }, true);

        expect(mocks.writeNativeBuiltinParameters).toHaveBeenCalledExactlyOnceWith('track-1', 'grand-1', {
            hammer_hardness: -0.35,
            tone_tilt: -0.3,
            stereo_width: 0.45,
            velocity_curve: 1.2,
        });
        expect(mocks.controls.setParam).not.toHaveBeenCalled();
    });

    it('does not write saved preset voicing for an unknown device', () => {
        const engine = resolveGrandBouleEngine({ deviceId: 'no-such-device' });

        engine.setPresetVoicing({ hammerHardness: -0.35, toneTilt: -0.3, stereoWidth: 0.45, velocityCurve: 1.2 }, true);

        expect(mocks.writeNativeBuiltinParameters).not.toHaveBeenCalled();
    });

    it('does not send nonfinite morph values to either carrier', () => {
        const engine = resolveGrandBouleEngine({ deviceId: 'grand-1' });
        applyGrandBouleMorphState(engine, {
            modelA: 'balanced-grand',
            modelB: 'clear-grand',
            morphPosition: NaN,
            layerBalance: 0,
            enabled: true,
        });

        expect(mocks.controls.setParam).not.toHaveBeenCalled();
        expect(mocks.writeNativeBuiltinParameters).not.toHaveBeenCalled();
    });

    it('returns the preview release from the addressed controls', () => {
        const release = vi.fn();
        mocks.controls.startPreviewNote.mockReturnValueOnce(release);
        const engine = resolveGrandBouleEngine({ deviceId: 'grand-1' });
        expect(engine.startPreviewNote({ midiNote: 60, velocity: 0.4 })).toBe(release);
        expect(mocks.controls.startPreviewNote).toHaveBeenCalledWith(60, 0.4);
    });

    it('starts panel preview on the current native carrier even when the ready Worker twin is gated', () => {
        const engine = resolveGrandBouleEngine({ deviceId: 'grand-1' });
        const release = vi.fn();
        mocks.isDeviceCarriedByNativeSession.mockReturnValue(true);
        mocks.startNativeGrandBoulePreviewNote.mockReturnValue(release);

        const result = startGrandBoulePreviewNote({
            engine,
            store: createGrandBouleStore('grand-1'),
            midiNote: 60,
            velocity: 0.4,
        });

        expect(mocks.startNativeGrandBoulePreviewNote).toHaveBeenCalledExactlyOnceWith({
            trackId: 'track-1',
            deviceId: 'grand-1',
            note: 60,
            velocity: 0.4,
        });
        expect(mocks.controls.startPreviewNote).not.toHaveBeenCalled();
        expect(result).toBe(release);
    });

    it('uses the addressed native body from the same mounted handle before the Worker is ready', () => {
        mocks.controls.ready = false;
        const engine = resolveGrandBouleEngine({ deviceId: 'grand-1', runtimeControls: null });
        const store = createStore({
            initialData: {
                ...createDefaultGrandBouleState(),
                midiCalibration: {
                    ...createDefaultMidiCalibration(),
                    velocityCurveExponent: 2,
                    velocityFloor: 0.1,
                    velocityCeiling: 0.9,
                },
            },
        });
        const preview = { engine, store, midiNote: 60, velocity: 0.5 };

        expect(engine.isReady()).toBe(false);
        expect(startGrandBoulePreviewNote(preview)).toBeUndefined();
        expect(mocks.startNativeGrandBoulePreviewNote).not.toHaveBeenCalled();
        expect(mocks.controls.startPreviewNote).not.toHaveBeenCalled();

        const release = vi.fn();
        mocks.isDeviceCarriedByNativeSession.mockReturnValue(true);
        mocks.startNativeGrandBoulePreviewNote.mockReturnValue(release);
        const releaseStrike = startGrandBoulePreviewNote(preview);

        expect(mocks.startNativeGrandBoulePreviewNote).toHaveBeenCalledExactlyOnceWith({
            trackId: 'track-1',
            deviceId: 'grand-1',
            note: 60,
            velocity: expect.closeTo(0.3),
        });
        expect(releaseStrike).toBe(release);
        expect(mocks.controls.startPreviewNote).not.toHaveBeenCalled();
        expect(engine.isReady()).toBe(false);
        expect(engine.getAnalyserNode()).toBeNull();

        engine.noteOn({ midiNote: 60, velocity: 0.5 });
        engine.setCalibration({ sustainThreshold: 0.6, ccSmoothingMs: 40 });
        engine.setSustain({ position: 1 });
        expect(mocks.controls.noteOn).not.toHaveBeenCalled();
        expect(mocks.controls.setParam).not.toHaveBeenCalled();
        expect(mocks.controls.setSustain).not.toHaveBeenCalled();
        expect(mocks.writeNativeBuiltinParameters).not.toHaveBeenCalled();
        expect(mocks.sendNativeLiveMidiControl).not.toHaveBeenCalled();
    });

    it('does not start the Worker while the native carrier is awaiting a realized target', () => {
        const engine = resolveGrandBouleEngine({ deviceId: 'grand-1' });
        mocks.isDeviceCarriedByNativeSession.mockReturnValue(true);

        expect(engine.startPreviewNote({ midiNote: 60, velocity: 0.4 })).toBeUndefined();
        expect(mocks.startNativeGrandBoulePreviewNote).toHaveBeenCalledOnce();
        expect(mocks.controls.startPreviewNote).not.toHaveBeenCalled();
    });

    it('sends a panel damper movement to the engine body as well as the Web Audio node', () => {
        // The panel's pedals are the same foot as a physical one, and a
        // native-carried piano hears nothing the engine body is not sent.
        const engine = resolveGrandBouleEngine({ deviceId: 'grand-1' });

        engine.setSustain({ position: 1 });

        expect(mocks.controls.setSustain).toHaveBeenCalledWith(1);
        // The raw 7-bit value for the resolved track and device: the engine's
        // body divides CC 64 by full scale itself.
        expect(mocks.sendNativeLiveMidiControl).toHaveBeenCalledTimes(1);
        expect(mocks.sendNativeLiveMidiControl).toHaveBeenCalledWith({
            trackId: 'track-1',
            deviceId: 'grand-1',
            controller: 64,
            value: 127,
            channel: 0,
        });
    });

    it.each([
        { position: 0.5, wire: 64 },
        { position: 0.3, wire: 38 },
    ])('quantizes a damper position of $position once for both carriers', (subject) => {
        // The body divides CC64 by full scale, so the web node has to take the
        // wire value back over full scale: at the panel's reachable 0.50 step
        // the raw position sat on the wrong side of the half-travel threshold
        // both carriers engage above, so the native piano sustained and the
        // web one did not.
        const engine = resolveGrandBouleEngine({ deviceId: 'grand-1' });

        engine.setSustain({ position: subject.position });

        expect(mocks.controls.setSustain).toHaveBeenCalledWith(subject.wire / 127);
        expect(mocks.sendNativeLiveMidiControl).toHaveBeenCalledWith({
            trackId: 'track-1',
            deviceId: 'grand-1',
            controller: 64,
            value: subject.wire,
            channel: 0,
        });
    });

    it.each([
        { pedal: 'sostenuto' as const, controller: 66, setter: mocks.controls.setSostenuto },
        { pedal: 'una corda' as const, controller: 67, setter: mocks.controls.setUnaCorda },
    ])('sends a panel $pedal switch to both bodies, engaged and released', (subject) => {
        const engine = resolveGrandBouleEngine({ deviceId: 'grand-1' });
        const move = subject.controller === 66 ? engine.setSostenuto : engine.setUnaCorda;

        move({ engaged: true });
        move({ engaged: false });

        expect(subject.setter.mock.calls).toEqual([[true], [false]]);
        expect(mocks.sendNativeLiveMidiControl.mock.calls).toEqual([
            [{ trackId: 'track-1', deviceId: 'grand-1', controller: subject.controller, value: 127, channel: 0 }],
            [{ trackId: 'track-1', deviceId: 'grand-1', controller: subject.controller, value: 0, channel: 0 }],
        ]);
    });

    it('mirrors a calibration write onto both the Web Audio node and the native session', () => {
        const engine = resolveGrandBouleEngine({ deviceId: 'grand-1' });

        engine.setCalibration({ sustainThreshold: 0.6, ccSmoothingMs: 40 });

        expect(mocks.controls.setParam).toHaveBeenCalledWith('sustain_threshold', 0.6);
        expect(mocks.controls.setParam).toHaveBeenCalledWith('cc_smoothing_ms', 40);
        expect(mocks.writeNativeBuiltinParameters).toHaveBeenCalledExactlyOnceWith('track-1', 'grand-1', {
            sustain_threshold: 0.6,
            cc_smoothing_ms: 40,
        });
    });

    it('writes no calibration natively for a device on no track', () => {
        // A device the resolver cannot find on any track never reaches the
        // ready-controls branch that constructs the native write, so the
        // disconnected handle's own no-op is what a caller gets instead.
        const engine = resolveGrandBouleEngine({ deviceId: 'no-such-device' });

        engine.setCalibration({ sustainThreshold: 0.6, ccSmoothingMs: 40 });

        expect(mocks.writeNativeBuiltinParameters).not.toHaveBeenCalled();
    });
});
