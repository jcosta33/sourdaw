import { beforeEach, describe, expect, it } from 'vitest';

import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { type Track } from '#/modules/Arrangement/stores';
import { defaultTransportState } from '#/modules/Transport/stores';
import { projectPpqEndpoints, resolveTempoAtBeat } from '#/modules/Transport/useCases';

import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';
import { configureOfflinePpqEndpointProjection } from '../../configureOfflinePpqEndpointProjection';
import { captureOfflineRenderInput } from '../captureOfflineRenderInput';
import { type OfflineRenderProjectSource } from '../OfflineRenderSource';
import { resolveOfflineMixAudibility } from '../resolveOfflineMixAudibility';

function makeTrack(overrides: Partial<Track> & { id: string }): Track {
    return {
        name: overrides.id,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#ffffff',
        clips: [],
        devices: [],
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
        ...overrides,
    };
}

function captureWithRoutes(tracks: Track[], sidechainRoutes: OfflineRenderProjectSource['sidechainRoutes']) {
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    return captureOfflineRenderInput(
        { durationBeats: 4 },
        {
            project: {
                tracks: { tracks, selectedTrackId: null },
                midi: { probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                transport: { ...defaultTransportState, tempo: 120 },
                tempoMap: null,
                timeSignatureMap: null,
                automationLanes: [],
                takeLanes: null,
                gainEnvelopes: {},
                sidechainRoutes,
                grooveTemplates: null,
                chordTrack: null,
                yeastProcessorsByDevice: {},
            },
        }
    );
}

function makeSidechainDevice(id: string): Track['devices'][number] {
    return {
        id,
        name: 'Sidechain',
        type: 'builtin-sidechain-compressor',
        bypassed: false,
        parameterValues: {},
    };
}

describe('resolveOfflineMixAudibility', () => {
    beforeEach(() => {
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        configureOfflinePpqEndpointProjection({ project: projectPpqEndpoints, resolveTempoAtBeat });
    });

    it('schedules muted pre-fader sidechain sources but omits muted post-fader sources', () => {
        const target = makeTrack({
            id: 'target',
            devices: [makeSidechainDevice('comp-1'), makeSidechainDevice('comp-2')],
        });
        const preKey = makeTrack({ id: 'pre-key', muted: true });
        const postKey = makeTrack({ id: 'post-key', muted: true });
        const input = captureWithRoutes(
            [target, preKey, postKey],
            [
                {
                    id: 'r-pre',
                    sourceTrackId: 'pre-key',
                    targetTrackId: 'target',
                    targetDeviceId: 'comp-1',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'pre-fader',
                },
                {
                    id: 'r-post',
                    sourceTrackId: 'post-key',
                    targetTrackId: 'target',
                    targetDeviceId: 'comp-2',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'post-fader',
                },
            ]
        );

        const audibility = resolveOfflineMixAudibility(input);

        expect(audibility.scheduledTracks.map((t) => t.id)).toEqual(['target', 'pre-key']);
    });

    it('schedules a sidechain source when destination is soloed with directOutputMuted and gated sends', () => {
        const target = makeTrack({ id: 'target', soloed: true, devices: [makeSidechainDevice('comp-1')] });
        const key = makeTrack({
            id: 'key',
            sends: [{ busId: 'reverb', level: 0.5, preFader: false }],
        });
        const reverb = makeTrack({ id: 'reverb', kind: 'bus', soloSafe: true });
        const unrelated = makeTrack({ id: 'unrelated' });
        const input = captureWithRoutes(
            [target, key, reverb, unrelated],
            [
                {
                    id: 'r-1',
                    sourceTrackId: 'key',
                    targetTrackId: 'target',
                    targetDeviceId: 'comp-1',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'pre-fader',
                },
            ]
        );

        const audibility = resolveOfflineMixAudibility(input);

        expect(audibility.scheduledTracks.map((t) => t.id)).toEqual(['target', 'reverb', 'key']);
        expect(audibility.sendAudition.ungatedFeederTrackIds).toEqual(new Set(['key']));
        expect(audibility.sendAudition.directOutputMutedTrackIds).toEqual(new Set(['key']));
        expect(audibility.sendAudition.allowedSendBusIdsByTrackId.get('key')?.has('reverb')).toBe(false);
    });

    it('returns an empty sendAudition when no renderable sidechain routes are present', () => {
        const source = makeTrack({
            id: 'source',
            sends: [{ busId: 'reverb', level: 0.5, preFader: false }],
        });
        const reverb = makeTrack({ id: 'reverb', kind: 'bus', soloed: true, soloSafe: false });
        const input = captureWithRoutes([source, reverb], []);

        const audibility = resolveOfflineMixAudibility(input);

        expect(audibility.sendAudition.ungatedFeederTrackIds.size).toBe(0);
        expect(audibility.sendAudition.feederMutedByTrackId.size).toBe(0);
        expect(audibility.sendAudition.directOutputMutedTrackIds.size).toBe(0);
        expect(audibility.sendAudition.allowedSendBusIdsByTrackId.size).toBe(0);
    });

    it('returns an empty sendAudition for a dangling sidechain route with no wired compressor', () => {
        const key = makeTrack({
            id: 'key',
            sends: [{ busId: 'reverb', level: 0.5, preFader: false }],
        });
        const target = makeTrack({ id: 'target', soloed: true });
        const reverb = makeTrack({ id: 'reverb', kind: 'bus', soloSafe: true });
        const input = captureWithRoutes(
            [target, key, reverb],
            [
                {
                    id: 'r-dangling',
                    sourceTrackId: 'key',
                    targetTrackId: 'target',
                    targetDeviceId: 'missing-comp',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'pre-fader',
                },
            ]
        );

        const audibility = resolveOfflineMixAudibility(input);

        expect(audibility.sendAudition.ungatedFeederTrackIds.size).toBe(0);
        expect(audibility.sendAudition.directOutputMutedTrackIds.size).toBe(0);
    });

    it('omits a muted pre-fader sidechain source when its route has no wired target compressor', () => {
        const key = makeTrack({ id: 'key', muted: true });
        const target = makeTrack({ id: 'target' });
        const input = captureWithRoutes(
            [target, key],
            [
                {
                    id: 'r-dangling',
                    sourceTrackId: 'key',
                    targetTrackId: 'target',
                    targetDeviceId: 'missing-comp',
                    targetParameterId: 'threshold',
                    gain: 1,
                    tap: 'pre-fader',
                },
            ]
        );

        const audibility = resolveOfflineMixAudibility(input);

        expect(audibility.scheduledTracks.map((t) => t.id)).toEqual(['target']);
    });
});
