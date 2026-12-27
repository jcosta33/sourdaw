/**
 * Two exports of one project must be the same samples.
 *
 * Every export builds a fresh `OfflineAudioContext`, and the built-in drum
 * voices keep their noise in a per-context buffer. If that buffer is filled
 * from `Math.random()`, each export draws different noise, so clap and maracas
 * hits differ between renders and a bounce never nulls against the one before.
 * Professional DAWs export bit-identically; so must this one.
 *
 * The track goes through the production offline scheduler (`scheduleTrackClips`
 * -> the registered drum voice) onto the sample-producing harness, and the two
 * renders are subtracted with the harness's strict null.
 *
 * The notes are the dedicated 808 kit's clap (39) and maracas (70). Both are
 * buffer source + gain + biquad, with no oscillator, so the harness (which
 * refuses `createOscillator`) can render them. They are the only noise
 * content, which makes the residual a direct measure of the noise buffer.
 *
 * The harness-owed guards for a device chain (`onWarning` throws, every
 * fixtured device present) do not apply: no `buildDeviceChain` is involved.
 * Their purpose, refusing a silent null between two empty renders, is served
 * by asserting the render carries signal.
 */

import { describe, expect, it, vi } from 'vitest';

import { type Track } from '#/modules/Arrangement/stores';
import { type MidiStoreState } from '#/modules/MIDI/stores';
import * as synthVoices from '#/modules/Synth/useCases';

import { type DeviceNodeEntry } from '../../buildDeviceChain';
import { builtinSynthVoice } from '../../scheduling/builtinSynthVoice';
import { scheduleTrackClips } from '../scheduleTrackClips';
import { type PendingWorkletEvent } from '../types';

import {
    createNullTestRenderHarness,
    nullTest,
    type HarnessRenderContext,
    type RenderedBuffer,
} from './nullTestRenderHarness';

// The voices this spec's notes sound through, as the composition root registers them.
builtinSynthVoice.configure(synthVoices);

vi.mock('../../latencyCompensation/compensation/getCompensationDelay', () => ({
    getCompensationDelay: () => 0,
}));

vi.mock('../../../repositories/offlineScheduler/automationScheduling', () => ({
    scheduleTrackAutomation: vi.fn(),
}));

vi.mock('../checkCancel', () => ({
    checkCancel: vi.fn(),
}));

const SAMPLE_RATE = 48_000;
const RENDER_SECONDS = 2;
const TEMPO = 120;
/** Residual at or below this is a bit-identical repeat for any practical purpose. */
const REPEAT_BUDGET_DBFS = -100;

/** The render must carry signal well above this, or the null is vacuous. */
const SIGNAL_FLOOR_DBFS = -40;

const CLAP_NOTE = 39;
const MARACAS_NOTE = 70;
const NOTE_BEATS = [0, 1, 2, 3] as const;

const harness = createNullTestRenderHarness();

type ConnectableNode = { connect: (to: unknown) => unknown };

function makeTrack(): Track {
    return {
        id: 'track-drums',
        name: 'Drums',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ff0000',
        clips: [
            {
                id: 'clip-1',
                trackId: 'track-drums',
                name: 'Pattern',
                startBeat: 0,
                endBeat: 8,
                type: 'midi',
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '#fff',
                locked: false,
                muted: false,
            },
        ],
        devices: [
            {
                id: 'drum-1',
                name: 'Drums',
                type: 'builtin-drum-kit',
                bypassed: false,
                parameterValues: { kit: 0 },
            },
        ],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
    } satisfies Track;
}

function makeMidi(): NonNullable<MidiStoreState> {
    const notes = NOTE_BEATS.map((beat, index) => ({
        id: `note-${index}`,
        pitch: index % 2 === 0 ? CLAP_NOTE : MARACAS_NOTE,
        startBeat: beat,
        duration: 0.25,
        velocity: 110,
    }));
    return { probabilitySeed: 1, notesByClipId: { 'clip-1': notes }, ccByClipId: {}, pitchBendByClipId: {} };
}

/** One export of the drum track: a fresh offline context, scheduled and rendered. */
async function renderDrumTrack(): Promise<RenderedBuffer> {
    const context: HarnessRenderContext = new harness.OfflineAudioContext(
        2,
        SAMPLE_RATE * RENDER_SECONDS,
        SAMPLE_RATE,
        { automation: 'scheduled' }
    );
    const trackInput = context.createGain() as ConnectableNode;
    trackInput.connect(context.destination);

    const track = makeTrack();
    const pendingWorkletEvents: PendingWorkletEvent[] = [];
    const deviceEntriesByTrack = new Map<string, DeviceNodeEntry[]>([[track.id, []]]);

    await scheduleTrackClips({
        offlineCtx: context as unknown as OfflineAudioContext,
        track,
        midi: makeMidi(),
        trackInputNode: trackInput as unknown as GainNode,
        trackGainNode: {} as GainNode,
        trackPanNode: {} as StereoPannerNode,
        destination: {} as AudioNode,
        durationSeconds: RENDER_SECONDS,
        regionEndSeconds: RENDER_SECONDS,
        defaultTempo: TEMPO,
        changes: [],
        projections: {
            projectMidiEvents: (input) => {
                if (input.phase === 'sequencer-groove') {
                    return input.events;
                }
                return input.events.map((event) => ({
                    ...event,
                    startBeat: input.iterationStartBeat + event.startBeat,
                }));
            },
            projectPpqEndpoints: ({ startPpq, endPpq, defaultTempo, sampleRate }) => {
                const startSamples = Math.round((startPpq / defaultTempo) * 60 * sampleRate);
                const endSamples = Math.round((endPpq / defaultTempo) * 60 * sampleRate);
                return {
                    startSamples,
                    endSamples,
                    durationSamples: endSamples - startSamples,
                    startSeconds: startSamples / sampleRate,
                    endSeconds: endSamples / sampleRate,
                    durationSeconds: (endSamples - startSamples) / sampleRate,
                };
            },
            processYeastMidi: (input) =>
                input.events.map((event) => ({ ...event, timePpq: event.timePpq ?? event.timeSamples })),
            resolveTempoAtBeat: ({ defaultTempo }) => defaultTempo,
            selectMidiEventProbability: () => true,
            projectChordPitch: ({ pitch }) => pitch,
            evaluateAutomationValue: () => null,
            resolveArticulationId: () => null,
        },
        pendingWorkletEvents,
        allTracks: [track],
        deviceEntriesByTrack,
        regionStartBeat: 0,
    });

    return await context.startRendering();
}

describe('built-in drum kit offline render, twice', () => {
    it('repeats sample-exactly across two fresh offline contexts', async () => {
        const first = await renderDrumTrack();
        const second = await renderDrumTrack();

        const { residualPeakDbfs, signalPeakDbfs } = nullTest({ a: first, b: second });
        // A null between two silent renders proves nothing.
        expect(signalPeakDbfs).toBeGreaterThan(SIGNAL_FLOOR_DBFS);
        expect(residualPeakDbfs).toBeLessThanOrEqual(REPEAT_BUDGET_DBFS);
    });
});
