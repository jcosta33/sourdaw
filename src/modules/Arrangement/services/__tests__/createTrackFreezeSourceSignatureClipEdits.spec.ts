import { describe, expect, it } from 'vitest';

import { resolveNativeBacteriaModAssignments } from '#/modules/Bacteria/useCases';

import { ClipDummy } from '../../__tests__/ClipDummy';
import { type Clip } from '../../models/Track';
import { createTrackFreezeSourceSignature } from '../createTrackFreezeSourceSignature';

// Audit #4591 — a frozen track keeps replaying its rendered buffer until
// `initStalenessDetection` sees the freeze source signature change. Every
// clip edit that changes what the track sounds like must change it, or the
// frozen track keeps playing — live and in export — audio it no longer has.
describe('freeze source signature and audible clip edits', () => {
    const base: Clip = ClipDummy.create({ id: 'clip-b', startBeat: 4, endBeat: 8, audioBufferId: 'buffer-b' });

    function signatureOf(clip: Clip): string {
        return createTrackFreezeSourceSignature({ clips: [clip], devices: [] }, resolveNativeBacteriaModAssignments);
    }

    it.each([
        ['muting the clip', { muted: true }],
        ['a fade-in', { fadeInBeats: 1 }],
        ['a fade-out', { fadeOutBeats: 1 }],
        ['slipping the content', { audioOffsetBeats: 2 }],
        ['swapping the audio buffer (reverse)', { audioBufferId: 'buffer-b-reversed' }],
    ] as const)('changes when an edit is %s', (_edit, change) => {
        expect(signatureOf({ ...base, ...change })).not.toBe(signatureOf(base));
    });

    it.each([
        { audioOffsetSeconds: 0 },
        { audioLoopStartSeconds: -1 },
        { audioLoopPassEntrySeconds: 0 },
        { audioLoopPassOriginBeat: 2 },
    ])('invalidates a frozen render when a physical audio source anchor changes %j', (change) => {
        const canonical: Clip = {
            ...base,
            startBeat: 2,
            endBeat: 9,
            loopEnabled: true,
            loopLength: 4,
            loopOriginBeat: 0,
            audioOffsetSeconds: 1.5,
            audioLoopStartSeconds: 0,
            audioLoopPassEntrySeconds: 0.5,
            audioLoopPassOriginBeat: 1,
            stretchMode: 'timestretch',
            stretchRatio: 2,
        };
        expect(signatureOf({ ...canonical, ...change })).not.toBe(signatureOf(canonical));
    });

    describe('Knead pitch edits', () => {
        const firstBlob = {
            id: 'blob-1',
            startTime: 0.5,
            endTime: 1.5,
            pitchCenterCents: 5800,
            originalPitchCenterCents: 6000,
            pitchCurveCents: [6000, 5800],
            voicedConfidence: 0.9,
        };
        const secondBlob = {
            id: 'blob-2',
            startTime: 2,
            endTime: 3,
            pitchCenterCents: 6100,
            originalPitchCenterCents: 6000,
            pitchCurveCents: [6000, 6100],
            voicedConfidence: 0.8,
        };
        const kneaded: Clip = {
            ...base,
            kneadState: {
                blobs: [firstBlob, secondBlob],
                retuneSpeedMs: 25,
                humanizePercent: 40,
                formantPreserve: true,
            },
        };

        function withKneadState(change: Partial<NonNullable<Clip['kneadState']>>): Clip {
            const state = kneaded.kneadState;
            if (!state) {
                throw new Error('Expected the Knead fixture to carry state');
            }
            return { ...kneaded, kneadState: { ...state, ...change } };
        }

        function signatureWithBlobs(blobs: NonNullable<Clip['kneadState']>['blobs']): string {
            return signatureOf(withKneadState({ blobs }));
        }

        it('changes when a clip gains Knead state', () => {
            expect(signatureOf(kneaded)).not.toBe(signatureOf(base));
        });

        it.each([
            ['the pitch center moves', { ...firstBlob, pitchCenterCents: 6400 }],
            ['the original pitch center moves', { ...firstBlob, originalPitchCenterCents: 5900 }],
            ['the blob window moves', { ...firstBlob, startTime: 0.75, endTime: 1.75 }],
        ])('changes when %s', (_edit, changedBlob) => {
            expect(signatureWithBlobs([changedBlob, secondBlob])).not.toBe(signatureWithBlobs([firstBlob, secondBlob]));
        });

        it('changes when overlapping blobs swap order', () => {
            expect(signatureWithBlobs([secondBlob, firstBlob])).not.toBe(signatureWithBlobs([firstBlob, secondBlob]));
        });

        it.each([
            ['the retune speed changes', { retuneSpeedMs: 40 }],
            ['the formant switch changes', { formantPreserve: false }],
        ] as const)('changes when %s', (_edit, change) => {
            expect(signatureOf(withKneadState(change))).not.toBe(signatureOf(kneaded));
        });

        it('treats a missing original pitch center as the current center', () => {
            const neutralBlob = {
                ...firstBlob,
                pitchCenterCents: 6000,
                originalPitchCenterCents: undefined,
            };
            const explicit = { ...neutralBlob, originalPitchCenterCents: 6000 };
            expect(signatureWithBlobs([neutralBlob])).toBe(signatureWithBlobs([explicit]));
        });

        it('ignores Knead data the offline worklet does not read', () => {
            const ignored = withKneadState({
                humanizePercent: 80,
                blobs: [
                    {
                        ...firstBlob,
                        id: 'renamed-blob',
                        pitchCurveCents: [5900, 5700],
                        voicedConfidence: 0.4,
                    },
                    secondBlob,
                ],
            });
            expect(signatureOf(ignored)).toBe(signatureOf(kneaded));
        });
    });
});
