import { describe, expect, it } from 'vitest';

import { type Track } from '#/modules/Arrangement/stores';

import { CANONICAL_PROJECT_ID_VERSION, type ProjectData } from '../../../models/ProjectData';
import { hydrateArrangementTracks } from '../fileIO/hydrateArrangementTracks';
import { serializeArrangementTracks } from '../fileIO/serializeArrangementTracks';
import { collectProjectAllBufferIds } from '../helpers/collectProjectAllBufferIds';
import { collectProjectAudioBufferIds } from '../helpers/collectProjectAudioBufferIds';
import { collectProjectFreezeOnlyBufferIds } from '../helpers/collectProjectFreezeOnlyBufferIds';
import { collectTrackStateAudioBufferIds } from '../helpers/collectTrackStateAudioBufferIds';
import { isHydratableProjectData } from '../helpers/isHydratableProjectData';

function makeTrack(overrides: Partial<Track['clips'][number]> = {}): Track {
    return {
        id: 'track-1',
        name: 'Vocal',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#2288cc',
        clips: [
            {
                id: 'clip-1',
                trackId: 'track-1',
                name: 'Take 1',
                startBeat: 0,
                endBeat: 4,
                type: 'audio',
                audioBufferId: 'buf-orig-denoised-1',
                originalAudioBufferId: 'buf-orig',
                denoisedAudioBufferId: 'buf-orig-denoised-1',
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
                color: '#2288cc',
                locked: false,
                muted: false,
                ...overrides,
            },
        ],
        devices: [],
        sends: [],
        midiFx: [],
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
    };
}

function makeProjectData(tracks: ReturnType<typeof serializeArrangementTracks>): ProjectData {
    return {
        version: CANONICAL_PROJECT_ID_VERSION,
        meta: {
            projectId: '11111111-1111-4111-8111-111111111111',
            name: 'Denoise Persistence Test',
            createdAt: 1,
            updatedAt: 2,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: '12-TET', frequencies: [] },
        },
        transport: {
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            loopStart: 0,
            loopEnd: 16,
            isLooping: false,
            metronomeEnabled: false,
            metronomeVolume: 0.5,
            punchInEnabled: false,
            punchInBeat: 0,
            punchOutBeat: 4,
            countInEnabled: false,
            countInBars: 1,
            preRollEnabled: false,
            preRollBars: 1,
            masterGain: 0.8,
        },
        arrangement: { tracks },
        automation: { lanes: [] },
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        mixer: { master: { gain: 0.8, pan: 0 }, buses: [] },
        markers: [],
        history: { checkpoints: [] },
    };
}

describe('clip denoise A/B persistence round-trip and buffer collection', () => {
    it('preserves original, denoised, and active buffer ids through serialize, validate, and hydrate', () => {
        const runtimeTrack = makeTrack();
        const serialized = serializeArrangementTracks([runtimeTrack]);
        const projectData = makeProjectData(serialized);

        expect(isHydratableProjectData(projectData)).toBe(true);
        const hydrated = hydrateArrangementTracks(projectData.arrangement.tracks);
        const clip = hydrated[0]!.clips[0]!;
        expect(clip.audioBufferId).toBe('buf-orig-denoised-1');
        expect(clip.originalAudioBufferId).toBe('buf-orig');
        expect(clip.denoisedAudioBufferId).toBe('buf-orig-denoised-1');
    });

    it('omits denoise fields when absent on an ordinary clip', () => {
        const runtimeTrack = makeTrack({
            audioBufferId: 'plain-buf',
            originalAudioBufferId: undefined,
            denoisedAudioBufferId: undefined,
        });
        const serializedClip = serializeArrangementTracks([runtimeTrack])[0]!.clips[0]!;
        expect(serializedClip).not.toHaveProperty('originalAudioBufferId');
        expect(serializedClip).not.toHaveProperty('denoisedAudioBufferId');

        const hydratedClip = hydrateArrangementTracks([serializeArrangementTracks([runtimeTrack])[0]!])[0]!.clips[0]!;
        expect(hydratedClip).not.toHaveProperty('originalAudioBufferId');
        expect(hydratedClip).not.toHaveProperty('denoisedAudioBufferId');
    });

    it('collects both original and denoised buffers across all persistence collectors', () => {
        const runtimeTrack = makeTrack({
            audioBufferId: 'buf-orig',
            originalAudioBufferId: 'buf-orig',
            denoisedAudioBufferId: 'buf-orig-denoised-1',
        });
        runtimeTrack.freezeState = { status: 'unfrozen', frozenBufferId: 'buf-orig-denoised-1' };
        const serialized = serializeArrangementTracks([runtimeTrack]);
        const projectData = makeProjectData(serialized);

        expect(new Set(collectProjectAudioBufferIds({ data: projectData }))).toEqual(
            new Set(['buf-orig', 'buf-orig-denoised-1'])
        );
        expect(new Set(collectProjectAllBufferIds(projectData))).toEqual(new Set(['buf-orig', 'buf-orig-denoised-1']));
        expect(new Set(collectTrackStateAudioBufferIds({ tracks: [runtimeTrack] }))).toEqual(
            new Set(['buf-orig', 'buf-orig-denoised-1'])
        );
        // Because denoisedAudioBufferId is referenced by a clip, it is ordinary (not freeze-only).
        expect(collectProjectFreezeOnlyBufferIds(projectData)).toEqual([]);
    });

    it('rejects non-string denoise buffer ids during hydration validation', () => {
        const serialized = serializeArrangementTracks([makeTrack()]);
        const badData = makeProjectData(serialized) as unknown as Record<string, unknown>;
        const badClip = (badData.arrangement as { tracks: { clips: Record<string, unknown>[] }[] }).tracks[0]!
            .clips[0]!;
        badClip.originalAudioBufferId = 123;
        expect(isHydratableProjectData(badData)).toBe(false);
    });

    it('rejects freezeProjectId tagging on buffers referenced via originalAudioBufferId or denoisedAudioBufferId', () => {
        const track = makeTrack({
            audioBufferId: 'buf-orig',
            originalAudioBufferId: 'buf-orig',
            denoisedAudioBufferId: 'buf-orig-denoised-1',
        });
        track.freezeState = { status: 'unfrozen', frozenBufferId: 'buf-orig-denoised-1' };
        const projectData = makeProjectData(serializeArrangementTracks([track]));
        projectData.audioBuffers = {
            'buf-orig-denoised-1': {
                sampleRate: 48_000,
                numberOfChannels: 1,
                channelData: [''],
                freezeProjectId: projectData.meta.createdAt,
            },
        };
        expect(isHydratableProjectData(projectData)).toBe(false);
    });
});
