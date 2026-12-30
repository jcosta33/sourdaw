import { vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { type Clip, trackStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import { ensureTrackStrip, getCompensationDelay, getCurrentTime } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { midiStore, type MidiStoreState } from '#/modules/MIDI/stores';
import { projectClipControllerEvents, projectClipMidiEvents, projectCommittedGroove } from '#/modules/MIDI/useCases';
import { registerFaustDSP } from '#/modules/PluginHost/useCases';
import { processYeastMidi } from '#/modules/Yeast/useCases';

import { forgetStoredControllerEngagements } from '../services/storedControllerEngagement';
import { tempoMapStore } from '../stores/tempoMapStore';
import { timeSignatureMapStore } from '../stores/timeSignatureMapStore';
import { forgetHeldNoteExpression } from '../useCases/scheduling/forgetHeldNoteExpression';

import {
    engineStub,
    injectedWithheldDeviceTypes,
    realMidiUseCases,
    registerScheduledSourceMock,
    shouldPlayProbability,
} from './scheduleMidiNotesMocks';

export type MidiNote = MidiStoreState['notesByClipId'][string][number];

registerDeviceEnginePorts();

function midiTrack(overrides: Record<string, unknown> = {}) {
    return {
        id: 'track-1',
        kind: 'midi',
        muted: false,
        parentId: null,
        followChordTrack: false,
        devices: [],
        clips: [],
        sends: [],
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

/**
 * Registered through the real `registerFaustDSP`, not a stubbed lookup: the
 * `isInstrument` flag these fixtures carry is the same record
 * `createFaustStrategy` reads to decide `FaustDeviceStrategy.acceptsNotes`.
 * A hand-written fake registry here would let live and offline "agree" about a
 * module state neither one could actually be in.
 */
const PASSTHROUGH_DSP = 'process = _,_;';
const FAUST_INSTRUMENT_TYPE = registerFaustDSP('Synth', PASSTHROUGH_DSP, [], true).id;
const FAUST_EFFECT_TYPE = registerFaustDSP('Parity Fixture Reverb', PASSTHROUGH_DSP, [], false).id;

/** The production 808 definition, so a drum device on a chain has a real kit to voice. */
const { getDrumKitDefByIndex: productionDrumKitDefByIndex } =
    await vi.importActual<typeof import('#/modules/Synth/useCases')>('#/modules/Synth/useCases');
const KIT_808_DEF = productionDrumKitDefByIndex(0);

export function resetScheduleMidiNotesMocks(): void {
    vi.clearAllMocks();
    forgetStoredControllerEngagements();
    forgetHeldNoteExpression();
    injectedWithheldDeviceTypes.clear();
    (trackStore as { value: unknown }).value = { tracks: [] };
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
        input.events.map((event) => {
            if (input.eventsAreAbsolute) {
                return { ...event, startBeat: event.startBeat };
            }
            return { ...event, startBeat: input.iterationStartBeat + event.startBeat - input.midiOffsetBeats };
        })
    );
    // The projection has its own spec (loops, offsets, carry); here it only
    // places a plain clip's rows the way a note at that content beat is placed,
    // inside the window this tick owns.
    vi.mocked(projectClipControllerEvents).mockImplementation(({ controlChanges, clip, fromBeat, toBeat }) =>
        controlChanges
            .map((row) => ({
                ...row,
                beat: clip.startBeat + row.beat - (clip.midiOffsetBeats ?? 0),
                closesClip: false,
            }))
            .filter((row) => row.beat >= fromBeat && row.beat < toBeat)
    );
    vi.mocked(processYeastMidi).mockImplementation((input) => Promise.resolve([...input.events]));
    vi.mocked(projectCommittedGroove).mockImplementation(({ events }) => events);
    engineStub.sampleRate = 48_000;
    engineStub.nodesFor = () => [];
    vi.mocked(ensureTrackStrip).mockImplementation(
        (trackId) =>
            ({
                gainNode: {},
                preFaderTap: { connect: vi.fn() },
                deviceNodes: engineStub.nodesFor(trackId),
            }) as never
    );
    shouldPlayProbability.mockImplementation(() => true);
    vi.mocked(getCurrentTime).mockReturnValue(0);
    vi.mocked(getCompensationDelay).mockReturnValue(0);
}

export {
    engineStub,
    FAUST_EFFECT_TYPE,
    FAUST_INSTRUMENT_TYPE,
    injectedWithheldDeviceTypes,
    KIT_808_DEF,
    midiClip,
    midiTrack,
    realMidiUseCases,
    registerScheduledSourceMock,
    shouldPlayProbability,
};
