import { describe, expect, it } from 'vitest';

import { type Track } from '#/modules/Arrangement/stores';

import { hydrateArrangementTracks } from '../fileIO/hydrateArrangementTracks';
import { serializeArrangementTracks } from '../fileIO/serializeArrangementTracks';
import { isHydratableProjectData } from '../helpers/isHydratableProjectData';

function makeTrackWithClip(clipOverrides: Partial<Track['clips'][number]> = {}): Track {
    return {
        id: 'track-1',
        name: 'Audio',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ff0000',
        clips: [
            {
                id: 'clip-1',
                trackId: 'track-1',
                name: 'Cut',
                startBeat: 4,
                endBeat: 8,
                type: 'audio',
                audioBufferId: 'buf-1',
                fadeInBeats: 2,
                fadeOutBeats: 2,
                gain: 1,
                color: '#ff0000',
                locked: false,
                muted: false,
                ...clipOverrides,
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

function makeMinimalProject(tracks: unknown[]) {
    return {
        version: 2,
        meta: {
            projectId: '01950f0e-4a7e-7000-8000-000000000001',
            name: 'Test',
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
            punchOutBeat: 16,
            countInEnabled: false,
            countInBars: 1,
            preRollEnabled: false,
            preRollBars: 1,
            masterGain: 1,
        },
        arrangement: { tracks },
        automation: { lanes: [] },
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        mixer: { master: { gain: 1, pan: 0 }, buses: [] },
        markers: [],
        history: { checkpoints: [] },
    };
}

describe('project persistence partial fade endpoints', () => {
    it('round-trips valid partial fade endpoint fields and omits absent ones', () => {
        const track = makeTrackWithClip({
            fadeInStartGain: 0.25,
            fadeInEndGain: 0.75,
            fadeOutStartGain: 0.6,
            fadeOutEndGain: 0.1,
        });

        const serialized = serializeArrangementTracks([track]);
        const serializedClip = serialized[0]!.clips[0]!;
        expect(serializedClip.fadeInStartGain).toBe(0.25);
        expect(serializedClip.fadeInEndGain).toBe(0.75);
        expect(serializedClip.fadeOutStartGain).toBe(0.6);
        expect(serializedClip.fadeOutEndGain).toBe(0.1);
        expect(isHydratableProjectData(makeMinimalProject(serialized))).toBe(true);

        const hydrated = hydrateArrangementTracks(serialized);
        const hydratedClip = hydrated[0]!.clips[0]!;
        expect(hydratedClip.fadeInStartGain).toBe(0.25);
        expect(hydratedClip.fadeInEndGain).toBe(0.75);
        expect(hydratedClip.fadeOutStartGain).toBe(0.6);
        expect(hydratedClip.fadeOutEndGain).toBe(0.1);
    });

    it('keeps absent partial fade keys omitted for backward compatibility', () => {
        const track = makeTrackWithClip();
        const serialized = serializeArrangementTracks([track]);
        const serializedClip = serialized[0]!.clips[0]!;
        expect(Object.hasOwn(serializedClip, 'fadeInStartGain')).toBe(false);
        expect(Object.hasOwn(serializedClip, 'fadeInEndGain')).toBe(false);
        expect(Object.hasOwn(serializedClip, 'fadeOutStartGain')).toBe(false);
        expect(Object.hasOwn(serializedClip, 'fadeOutEndGain')).toBe(false);
        expect(isHydratableProjectData(makeMinimalProject(serialized))).toBe(true);

        const hydrated = hydrateArrangementTracks(serialized);
        const hydratedClip = hydrated[0]!.clips[0]!;
        expect(Object.hasOwn(hydratedClip, 'fadeInStartGain')).toBe(false);
        expect(Object.hasOwn(hydratedClip, 'fadeOutEndGain')).toBe(false);
    });

    it('rejects out-of-range partial fade gain values during project hydration validation', () => {
        const track = makeTrackWithClip({ fadeOutStartGain: 1.5 });
        const serialized = serializeArrangementTracks([track]);
        expect(Object.hasOwn(serialized[0]!.clips[0]!, 'fadeOutStartGain')).toBe(false);
        serialized[0]!.clips[0]!.fadeOutStartGain = 1.5;
        expect(isHydratableProjectData(makeMinimalProject(serialized))).toBe(false);
    });
});
