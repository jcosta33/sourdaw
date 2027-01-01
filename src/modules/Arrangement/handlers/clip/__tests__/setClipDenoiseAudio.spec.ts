import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type AppAction, type HandlerSessionActionEntry, type HandlerValidationContext } from '#/utils/handlerContract';

import { type Clip, type Track } from '../../../models/Track';
import { handleSetClipDenoiseAudio } from '../handleSetClipDenoiseAudio';
import { isSetClipDenoiseAudioSessionEntry } from '../isSetClipDenoiseAudioSessionEntry';

const mocks = vi.hoisted(() => ({
    getTrackStoreState: vi.fn(),
    setClipDenoiseAudio: vi.fn(() => true),
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({ getTrackStoreState: mocks.getTrackStoreState }));
vi.mock('../../../useCases/clipEditing/setClipDenoiseAudio', () => ({
    setClipDenoiseAudio: mocks.setClipDenoiseAudio,
}));

function makeTrack(clips: Clip[]): { tracks: Track[] } {
    return {
        tracks: [
            {
                id: 't1',
                name: 'Track 1',
                kind: 'audio',
                muted: false,
                soloed: false,
                armed: false,
                gain: 0.8,
                pan: 0,
                color: '#888888',
                clips,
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
                alternatives: [],
                vcaGroupId: null,
                midiOutputTrackId: null,
                followChordTrack: false,
            },
        ],
    };
}

function makeAudioClip(overrides: Partial<Clip> = {}): Clip {
    return {
        id: 'c1',
        trackId: 't1',
        name: 'Vocal',
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        audioBufferId: 'orig-buf',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#888888',
        locked: false,
        muted: false,
        ...overrides,
    };
}

describe('handleSetClipDenoiseAudio & isSetClipDenoiseAudioSessionEntry', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue(makeTrack([makeAudioClip()]));
    });

    it('returns conflict when clip is deleted before a guarded replay executes', () => {
        mocks.getTrackStoreState.mockReturnValue(makeTrack([]));
        const result = handleSetClipDenoiseAudio.execute({
            type: 'setClipDenoiseAudio',
            payload: {
                clipId: 'c1',
                audioBufferId: 'denoised-buf',
                originalAudioBufferId: 'orig-buf',
                denoisedAudioBufferId: 'denoised-buf',
                expectedAudioBufferId: 'orig-buf',
            },
        });
        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setClipDenoiseAudio).not.toHaveBeenCalled();
    });

    it('returns conflict for a non-audio clip on guarded replay', () => {
        mocks.getTrackStoreState.mockReturnValue(makeTrack([makeAudioClip({ type: 'midi' })]));
        const result = handleSetClipDenoiseAudio.execute({
            type: 'setClipDenoiseAudio',
            payload: {
                clipId: 'c1',
                audioBufferId: 'denoised-buf',
                expectedAudioBufferId: 'orig-buf',
            },
        });
        expect(result).toEqual({ status: 'conflict' });
    });

    it('refuses empty expected strings and orphan expected denoise buffer ids', () => {
        const check = (action: Extract<AppAction, { type: 'setClipDenoiseAudio' }>) => {
            const context: HandlerValidationContext = { actions: [action], actionIndex: 0 };
            return handleSetClipDenoiseAudio.validationRefusalReason?.(action, context);
        };
        expect(
            check({
                type: 'setClipDenoiseAudio',
                payload: { clipId: 'c1', audioBufferId: 'denoised-buf', expectedAudioBufferId: '' },
            })
        ).toMatch(/empty/);
        expect(
            check({
                type: 'setClipDenoiseAudio',
                payload: { clipId: 'c1', audioBufferId: 'denoised-buf', expectedOriginalAudioBufferId: '' },
            })
        ).toMatch(/empty/);
        expect(
            check({
                type: 'setClipDenoiseAudio',
                payload: { clipId: 'c1', audioBufferId: 'denoised-buf', expectedDenoisedAudioBufferId: 'old-den' },
            })
        ).toMatch(/Expected audio buffer ID is required/);
        expect(
            handleSetClipDenoiseAudio.canReapplyAfterDivergence?.({
                type: 'setClipDenoiseAudio',
                payload: { clipId: 'c1', audioBufferId: 'denoised-buf', expectedAudioBufferId: '' },
            })
        ).toBe(false);
    });

    it('validates paired session entries and rejects mismatched action.expected*', () => {
        const validEntry: HandlerSessionActionEntry = {
            id: 'entry-1',
            action: {
                type: 'setClipDenoiseAudio',
                payload: {
                    clipId: 'c1',
                    audioBufferId: 'orig-buf-denoised-1',
                    originalAudioBufferId: 'orig-buf',
                    denoisedAudioBufferId: 'orig-buf-denoised-1',
                    expectedAudioBufferId: 'orig-buf',
                },
            },
            inverseAction: {
                type: 'setClipDenoiseAudio',
                payload: {
                    clipId: 'c1',
                    audioBufferId: 'orig-buf',
                    expectedAudioBufferId: 'orig-buf-denoised-1',
                    expectedOriginalAudioBufferId: 'orig-buf',
                    expectedDenoisedAudioBufferId: 'orig-buf-denoised-1',
                },
            },
            redoAction: {
                type: 'setClipDenoiseAudio',
                payload: {
                    clipId: 'c1',
                    audioBufferId: 'orig-buf-denoised-1',
                    originalAudioBufferId: 'orig-buf',
                    denoisedAudioBufferId: 'orig-buf-denoised-1',
                    expectedAudioBufferId: 'orig-buf',
                },
            },
        };
        expect(isSetClipDenoiseAudioSessionEntry(validEntry)).toBe(true);

        const mismatchedActionExpected: HandlerSessionActionEntry = {
            ...validEntry,
            action: {
                type: 'setClipDenoiseAudio',
                payload: {
                    clipId: 'c1',
                    audioBufferId: 'orig-buf-denoised-1',
                    originalAudioBufferId: 'orig-buf',
                    denoisedAudioBufferId: 'orig-buf-denoised-1',
                    expectedAudioBufferId: 'wrong-buf',
                },
            },
        };
        expect(isSetClipDenoiseAudioSessionEntry(mismatchedActionExpected)).toBe(false);
    });
});
