import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type Clip, deriveEffectiveAudibility, type Track, trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { ensureTrackStrip, getTrackStrip } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { projectClipMidiEvents, projectCommittedGroove } from '#/modules/MIDI/useCases';
import { sidechainStore } from '#/modules/Routing/stores';
import { processYeastMidi } from '#/modules/Yeast/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { tempoMapStore } from '../../../stores/tempoMapStore';
import { timeSignatureMapStore } from '../../../stores/timeSignatureMapStore';
import { scheduleFrozenTrack } from '../scheduleFrozenTrack';
import { scheduleMidiNotes } from '../scheduleMidiNotes';

/** Types withheld only inside tests that exercise the generic admission guard. */
const injectedWithheldDeviceTypes = vi.hoisted(() => new Set<string>());

vi.mock('#/infra/release/deviceReleaseAdmission', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/release/deviceReleaseAdmission')>();
    return {
        ...actual,
        isDeviceReleaseAdmitted: (deviceType: string) =>
            !injectedWithheldDeviceTypes.has(deviceType) && actual.isDeviceReleaseAdmitted(deviceType),
    };
});

const shouldPlayProbability = vi.hoisted(() => vi.fn((_input: { eventId: string }) => true));
const registerScheduledSourceMock = vi.hoisted(() => vi.fn<(node: AudioScheduledSourceNode) => void>());

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        findActiveVcaTrack: vi.fn(),
        sanitizeTrackSnapshot: actual.sanitizeTrackSnapshot,
        addWarpMarker: actual.addWarpMarker,
        markerStore: actual.markerStore,
        readMusicalRange: actual.readMusicalRange,
        readMusicalRangeInputs: actual.readMusicalRangeInputs,
        resolveEligibleDeviceWriteTarget: actual.resolveEligibleDeviceWriteTarget,
        adjustmentLayerStore: actual.adjustmentLayerStore,
        clampDeviceParamWrite: actual.clampDeviceParamWrite,
        clipHasActiveGainEnvelope: actual.clipHasActiveGainEnvelope,
        clipSelectionStore: actual.clipSelectionStore,
        deriveEffectiveAudibility: actual.deriveEffectiveAudibility,
        deriveVcaMultiplier: actual.deriveVcaMultiplier,
        gainEnvelopeStore: actual.gainEnvelopeStore,
        getGainEnvelopeSeries: actual.getGainEnvelopeSeries,
        getStoredWarpState: actual.getStoredWarpState,
        getTrackEligibility: actual.getTrackEligibility,
        getWarpState: actual.getWarpState,
        setWarpState: actual.setWarpState,
        shouldCreateLiveTrackStrip: actual.shouldCreateLiveTrackStrip,
        soloModeStore: actual.soloModeStore,
        takeLaneStore: actual.takeLaneStore,
        vcaGroupStore: actual.vcaGroupStore,
        readSoloWithheldPadTrackIds: actual.readSoloWithheldPadTrackIds,
        readSoloPadWithholding: actual.readSoloPadWithholding,
        trackStore: actual.trackStore,
    };
});
vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    midiStore: { value: null },
}));
vi.mock('#/modules/Automation/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/stores')>();
    return {
        modulationStore: actual.modulationStore,
        automationStore: { value: null },
    };
});
vi.mock('#/modules/Automation/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Automation/useCases')>();
    return {
        buildOfflineModulatorPlans: actual.buildOfflineModulatorPlans,
        getAutomationLaneCeiling: actual.getAutomationLaneCeiling,
        getAutomationValueAtBeat: vi.fn(() => null),
        isRecordingAutomation: vi.fn(() => false),
    };
});
vi.mock('#/modules/Toaster/stores', () => ({ toasterStore: { value: null } }));
vi.mock('../../../stores/tempoMapStore', () => ({
    tempoMapStore: { value: { changes: [] } },
}));
vi.mock('../../../stores/timeSignatureMapStore', () => ({
    timeSignatureMapStore: { value: { changes: [] } },
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    acceptsExternalPluginAutomationParameter: vi.fn(),
    clampDeviceParameterValue: vi.fn(),
    clampExternalPluginAutomationValue: vi.fn(),
    getAutomationDeviceDescriptor: vi.fn(),
    isDeviceParameterAutomatable: vi.fn(),
    resolveClipsWithComping: vi.fn((_trackId: string, clips: Clip[]) =>
        clips.map((clip) => ({
            ...clip,
            regionStartBeat: clip.startBeat,
            regionEndBeat: clip.endBeat,
            sourceStartBeat: clip.startBeat,
        }))
    ),
    getSynthParamsForTrack: vi.fn(() => ({})),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        engineParameterAdmissionRegistry: actual.engineParameterAdmissionRegistry,
        isBuiltinSynthDevice: actual.isBuiltinSynthDevice,
        findPadOutputHost: actual.findPadOutputHost,
        hostsStoredControllers: actual.hostsStoredControllers,
        readStoredControllerDefault: actual.readStoredControllerDefault,
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        hostsPadOutputs: actual.hostsPadOutputs,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        resolveDrumKitVoice: actual.resolveDrumKitVoice,
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
        builtinSynthVoice: { read: () => synthVoices },
        applyNoteExpression: vi.fn(),
        startNoteExpression: vi.fn(),
        advanceNoteExpression: vi.fn(),
        relocateNoteExpression: vi.fn(),
        registerScheduledSource: registerScheduledSourceMock,
        // The one definition of the MPE member default, as the production barrel
        // exports it (audit MD-8).
        getDefaultBendRangeSemitones: () => 48,
        getNoteExpressionDimensions: () => [],
        getCachedAudioBuffer: vi.fn(() => null),
        getCompensationDelay: vi.fn(() => 0),
        ensureTrackStrip: vi.fn(() => ({ gainNode: {}, preFaderTap: { connect: vi.fn() } })),
        getTrackStrip: vi.fn(),
        getCurrentTime: vi.fn(() => 0),
        getDrumKitByIndex: vi.fn(() => null),
        getAudioContext: vi.fn(() => ({
            sampleRate: 48000,
            createGain: vi.fn(() => ({ connect: vi.fn() })),
        })),
        scheduleFaustNote: vi.fn(),
    };
});
// The built-in synth voice this spec's notes sound through, read through the AudioEngine port.
const synthVoices = vi.hoisted(() => ({
    getDrumKitDefByIndex: vi.fn(() => null),
    scheduleDrumKitNote: vi.fn(),
    scheduleKitNote: vi.fn(),
    scheduleNote: vi.fn(),
}));
const { scheduleNote } = synthVoices;
vi.mock('#/modules/Yeast/useCases', () => ({
    processYeastMidi: vi.fn(),
    getYeastSchedulingLookahead: vi.fn(() => ({ earlyBeats: 0, lateBeats: 0 })),
}));
vi.mock('#/modules/MIDI/useCases', () => ({
    getChordAtBeat: vi.fn(),
    projectClipControllerEvents: vi.fn(() => []),
    projectClipControllerRestore: vi.fn(() => ({ moves: [], held: new Set() })),
    projectChannelBend: () => [],
    projectClipMidiEvents: vi.fn(),
    projectCommittedGroove: vi.fn(({ events }: { events: readonly unknown[] }) => events),
    resolveMidiNoteArticulationId: ({ deviceType, articulation }: { deviceType: string; articulation?: string }) =>
        deviceType === 'levain' && articulation === 'staccato' ? 8 : null,
    transposeForChordTrack: vi.fn((param: unknown) => param),
    shouldPlayMidiEvent: shouldPlayProbability,
}));
vi.mock('../scheduleFrozenTrack', () => ({
    scheduleFrozenTrack: vi.fn(() => true),
}));

function projectedStartBeat(
    input: { eventsAreAbsolute?: boolean; iterationStartBeat: number; midiOffsetBeats: number },
    startBeat: number
): number {
    if (input.eventsAreAbsolute) {
        return startBeat;
    }
    return input.iterationStartBeat + startBeat - input.midiOffsetBeats;
}

function midiTrack(overrides: Record<string, unknown> = {}) {
    return {
        id: 'track-1',
        kind: 'midi',
        muted: false,
        parentId: null,
        followChordTrack: false,
        devices: [],
        clips: [],
        freezeState: { status: 'unfrozen' },
        ...overrides,
    } as never;
}

function midiClip(overrides: Record<string, unknown> = {}): Clip {
    return {
        id: 'clip-1',
        type: 'midi',
        muted: false,
        startBeat: 0,
        endBeat: 4,
        gain: 1,
        loopEnabled: false,
        ...overrides,
    } as Clip;
}

/** The session the scheduler and the real solo rule both read. */
function publish(tracks: Track[]): void {
    trackStore.set({ tracks, selectedTrackId: null, ghostClips: [] });
}

// Audit #4591 — a muted track's pre-fader (cue) sends keep feeding their bus:
// the audio scheduler keeps such a track scheduled (FX-8 / #3651) and the
// offline mixdown schedules it too (`resolveOfflineMixAudibility`). The MIDI
// scheduler skips every muted MIDI track, so live and export disagree.
describe('scheduleMidiNotes — muted MIDI track with a pre-fader send', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        injectedWithheldDeviceTypes.clear();
        publish([]);
        sidechainStore.set({ routes: [] });
        (midiStore as { value: unknown }).value = null;
        (automationStore as { value: unknown }).value = null;
        (tempoMapStore as { value: unknown }).value = { changes: [] };
        (timeSignatureMapStore as { value: unknown }).value = { changes: [] };
        vi.mocked(resolveClipsWithComping).mockImplementation((_trackId, clips) =>
            clips.map((clip) => ({
                ...clip,
                regionStartBeat: clip.startBeat,
                regionEndBeat: clip.endBeat,
                sourceStartBeat: clip.startBeat,
            }))
        );
        vi.mocked(projectClipMidiEvents).mockImplementation((input) =>
            input.events.map((event) => ({ ...event, startBeat: projectedStartBeat(input, event.startBeat) }))
        );
        vi.mocked(processYeastMidi).mockImplementation((input) => Promise.resolve([...input.events]));
        vi.mocked(projectCommittedGroove).mockImplementation(({ events }) => events);
        vi.mocked(ensureTrackStrip).mockImplementation(
            () =>
                ({
                    gainNode: {},
                    preFaderTap: { connect: vi.fn() },
                    deviceNodes: [],
                }) as never
        );
        shouldPlayProbability.mockImplementation(() => true);
    });

    it('keeps playing a muted MIDI track whose pre-fader send feeds a bus', async () => {
        const synth = midiTrack({
            muted: true,
            clips: [midiClip()],
            sends: [{ id: 'send-1', busId: 'bus-verb', level: 1, preFader: true }],
        });
        const bus = midiTrack({ id: 'bus-verb', kind: 'bus', clips: [] });
        publish([synth, bus]);
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 0.5, velocity: 100 }] },
        };

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(vi.mocked(scheduleNote).mock.calls.map((call) => call[2])).toEqual([60]);
    });

    it('still skips a muted MIDI track with no pre-fader send', async () => {
        const synth = midiTrack({ muted: true, clips: [midiClip()], sends: [] });
        publish([synth]);
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 0.5, velocity: 100 }] },
        };

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(scheduleNote).not.toHaveBeenCalled();
    });

    it('skips a disabled MIDI track even when its pre-fader send targets an enabled bus', async () => {
        const synth = midiTrack({
            disabled: true,
            muted: false,
            clips: [midiClip()],
            sends: [{ id: 'send-1', busId: 'bus-verb', level: 1, preFader: true }],
        });
        const bus = midiTrack({ id: 'bus-verb', kind: 'bus', disabled: false, clips: [] });
        publish([synth, bus]);
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 0.5, velocity: 100 }] },
        };

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(scheduleNote).not.toHaveBeenCalled();
    });

    it('skips a muted non-disabled MIDI track whose pre-fader send targets only a disabled bus', async () => {
        const synth = midiTrack({
            disabled: false,
            muted: true,
            clips: [midiClip()],
            sends: [{ id: 'send-1', busId: 'bus-verb', level: 1, preFader: true }],
        });
        const bus = midiTrack({ id: 'bus-verb', kind: 'bus', disabled: true, clips: [] });
        publish([synth, bus]);
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 0.5, velocity: 100 }] },
        };

        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);

        expect(scheduleNote).not.toHaveBeenCalled();
    });

    it('keeps playing a muted MIDI track feeding a pre-fader sidechain route and skips post-fader', async () => {
        const synth: Track = midiTrack({ muted: true, clips: [midiClip()], sends: [] });
        const target: Track = midiTrack({
            id: 'bass',
            kind: 'audio',
            clips: [],
            devices: [
                {
                    id: 'comp-1',
                    name: 'Sidechain',
                    type: 'builtin-sidechain-compressor',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        });
        publish([synth, target]);
        (midiStore as { value: unknown }).value = {
            notesByClipId: { 'clip-1': [{ id: 'n1', pitch: 60, startBeat: 1, duration: 0.5, velocity: 100 }] },
        };

        sidechainStore.set({
            routes: [
                {
                    id: 'sc-post',
                    sourceTrackId: synth.id,
                    targetTrackId: target.id,
                    targetDeviceId: 'comp-1',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'post-fader',
                },
            ],
        });
        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);
        expect(scheduleNote).not.toHaveBeenCalled();

        sidechainStore.set({
            routes: [
                {
                    id: 'sc-pre',
                    sourceTrackId: synth.id,
                    targetTrackId: target.id,
                    targetDeviceId: 'comp-1',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'pre-fader',
                },
            ],
        });
        await scheduleMidiNotes(0, 4, 0, new Set<string>(), [], defaultTransportState, 120);
        expect(vi.mocked(scheduleNote).mock.calls.map((call) => call[2])).toEqual([60]);
    });
});

// A solo-gated pad's own strip is closed, but its notes would still reach the
// kit, whose shared reverb and delay leave through the folder strip the soloed
// pad keeps open. The same solo cases and pads are pinned for the export.
describe('scheduleMidiNotes — Toaster pads under solo', () => {
    const noteOn = vi.fn<(pad: number, velocity: number, note: number, sampleFrame?: number) => void>();
    const padIds = ['pad-a', 'pad-b', 'pad-c'];

    function padTrack(id: string, overrides: Record<string, unknown> = {}) {
        return {
            id,
            kind: 'midi',
            muted: false,
            disabled: false,
            soloed: false,
            soloSafe: false,
            parentId: 'toaster',
            outputId: 'toaster',
            followChordTrack: false,
            devices: [],
            sends: [],
            clips: [midiClip({ id: `clip-${id}`, endBeat: 8 })],
            freezeState: { status: 'unfrozen' },
            ...overrides,
        };
    }

    function session(soloed: readonly string[], padOverrides: Record<string, Record<string, unknown>> = {}) {
        const bus = { muted: false, disabled: false, soloSafe: false, parentId: null, clips: [], sends: [] };
        return [
            {
                ...bus,
                id: 'toaster',
                kind: 'folder',
                outputId: 'drums',
                devices: [{ id: 'kit', type: 'toaster', parameterValues: {} }],
                freezeState: { status: 'unfrozen' },
            },
            ...padIds.map((id) => padTrack(id, padOverrides[id])),
            { ...bus, id: 'drums', kind: 'bus', outputId: 'master', devices: [], freezeState: { status: 'unfrozen' } },
        ].map((track) => ({ ...track, soloed: soloed.includes(track.id) })) as unknown as Track[];
    }

    function scheduleWindow(fromBeat: number, scheduled: Set<string>) {
        return scheduleMidiNotes(fromBeat, fromBeat + 4, 0, scheduled, [], defaultTransportState, 120);
    }

    const postedPads = () => noteOn.mock.calls.map((call) => call[0]).sort((left, right) => left - right);

    beforeEach(() => {
        vi.clearAllMocks();
        (automationStore as { value: unknown }).value = null;
        (tempoMapStore as { value: unknown }).value = { changes: [] };
        (timeSignatureMapStore as { value: unknown }).value = { changes: [] };
        (midiStore as { value: unknown }).value = {
            notesByClipId: Object.fromEntries(
                [...padIds, 'synth'].map((id) => [
                    `clip-${id}`,
                    [1, 5].map((beat) => ({
                        id: `${id}-${beat}`,
                        pitch: 60,
                        startBeat: beat,
                        duration: 0.5,
                        velocity: 100,
                    })),
                ])
            ),
        };
        vi.mocked(resolveClipsWithComping).mockImplementation((_trackId, clips) =>
            clips.map((clip) => ({
                ...clip,
                regionStartBeat: clip.startBeat,
                regionEndBeat: clip.endBeat,
                sourceStartBeat: clip.startBeat,
            }))
        );
        vi.mocked(projectClipMidiEvents).mockImplementation((input) =>
            input.events.map((event) => ({ ...event, startBeat: projectedStartBeat(input, event.startBeat) }))
        );
        vi.mocked(projectCommittedGroove).mockImplementation(({ events }) => events);
        const strip = (trackId: string) => {
            const deviceNodes = [];
            if (trackId === 'toaster') {
                deviceNodes.push({ deviceId: 'kit', type: 'toaster', toasterControls: { ready: true, noteOn } });
            }
            return {
                gainNode: {},
                preFaderTap: { connect: vi.fn() },
                deviceNodes,
            } as never;
        };
        vi.mocked(ensureTrackStrip).mockImplementation(strip);
        vi.mocked(getTrackStrip).mockImplementation(strip);
        shouldPlayProbability.mockImplementation(() => true);
    });

    it.each([
        ['nothing', [], [0, 1, 2]],
        ['one pad', ['pad-a'], [0]],
        ['two pads', ['pad-a', 'pad-b'], [0, 1]],
        ['the Toaster folder', ['toaster'], [0, 1, 2]],
        ['the drums bus', ['drums'], [0, 1, 2]],
    ])('posts the audible pads to the kit when %s is soloed', async (_case, soloed, pads) => {
        publish(session(soloed));

        await scheduleWindow(0, new Set());

        expect(postedPads()).toEqual(pads);
    });

    // pad-b's strip is gated, its dry sound passing the soloed folder by, but the
    // kit's effects for it leave through that folder.
    it('posts a master-routed pad while the Toaster folder is soloed', async () => {
        publish(session(['toaster'], { 'pad-b': { outputId: 'master' } }));

        await scheduleWindow(0, new Set());

        expect(postedPads()).toEqual([0, 1, 2]);
    });

    it('posts every pad of a Solo Safe kit folder while an unrelated track is soloed', async () => {
        const tracks = session([]).map((track) => (track.id === 'toaster' ? { ...track, soloSafe: true } : track));
        const unrelated = midiTrack({
            id: 'synth',
            soloed: true,
            disabled: false,
            soloSafe: false,
            outputId: 'master',
            sends: [],
        });
        publish([...tracks, unrelated]);

        await scheduleWindow(0, new Set());

        expect(postedPads()).toEqual([0, 1, 2]);
    });

    it('posts the other pads again once the solo clears during playback', async () => {
        const scheduled = new Set<string>();
        publish(session(['pad-a']));
        await scheduleWindow(0, scheduled);
        expect(postedPads()).toEqual([0]);

        noteOn.mockClear();
        publish(session([]));
        await scheduleWindow(4, scheduled);

        expect(postedPads()).toEqual([0, 1, 2]);
    });

    // A folder that hosts no pad outputs has no strip, so soloing it engages nothing.
    it('posts every pad when only an ordinary folder with no strip is soloed', async () => {
        const folder = midiTrack({
            id: 'group',
            kind: 'folder',
            soloed: true,
            disabled: false,
            soloSafe: false,
            outputId: 'master',
            sends: [],
        });
        publish([...session([]), folder]);

        await scheduleWindow(0, new Set());

        expect(postedPads()).toEqual([0, 1, 2]);
    });

    it('withholds a gated pad even when it has a pre-fader send, whose tap the gate closes', async () => {
        const sends = [{ id: 'send-1', busId: 'drums', level: 1, preFader: true }];
        publish(session(['pad-a'], { 'pad-b': { sends } }));

        await scheduleWindow(0, new Set());

        expect(postedPads()).toEqual([0]);
    });

    it('still hands a gated frozen pad to its frozen playback', async () => {
        publish(session(['pad-a'], { 'pad-b': { freezeState: { status: 'frozen', frozenBufferId: 'frozen-b' } } }));

        await scheduleWindow(0, new Set());

        expect(vi.mocked(scheduleFrozenTrack).mock.calls.map((call) => call[0].id)).toEqual(['pad-b']);
    });

    it('still plays the notes of an ordinary solo-gated MIDI track', async () => {
        const synth = padTrack('synth', { parentId: null, outputId: 'master' });
        publish([...session(['pad-a']), synth as unknown as Track]);
        const { soloGatedByTrackId } = deriveEffectiveAudibility({
            tracks: trackStore.value!.tracks,
            soloMode: 'sip',
            stripTrackIds: new Set(trackStore.value!.tracks.map((track) => track.id)),
        });
        expect(soloGatedByTrackId.get('synth')).toBe(true);

        await scheduleWindow(0, new Set());

        expect(vi.mocked(scheduleNote)).toHaveBeenCalledTimes(1);
    });
});
