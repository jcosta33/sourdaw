import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';

vi.mock('../../../transformers/quantizeMidiNotes', () => ({
    quantizeMidiNotes: vi.fn(),
}));

vi.mock('../../../useCases/midiNoteTransforms/quantizeNotes', () => ({
    quantizeNotes: vi.fn(),
}));

vi.mock('../../getWritableMidiClipReplayGuard', () => ({
    getWritableMidiClipReplayGuardForBatch: vi.fn(() => ({
        trackId: 'track-1',
        expectedTrackFrozen: false,
        expectedClipLocked: false,
    })),
}));

vi.mock('../prepareMidiNoteTransformUndo', () => ({
    prepareMidiNoteTransformUndo: vi.fn(() => ({
        description: {
            label: 'Quantize notes',
            inverseAction: { type: 'restoreMidiClipNotes', payload: { clipId: 'c1' } },
        },
        isNoop: false,
    })),
}));

import { type MidiNote } from '../../../models/MidiNote';
import { quantizeMidiNotes } from '../../../transformers/quantizeMidiNotes';
import { quantizeNotes } from '../../../useCases/midiNoteTransforms/quantizeNotes';
import { handleQuantizeNotes } from '../handleQuantizeNotes';
import { prepareMidiNoteTransformUndo } from '../prepareMidiNoteTransformUndo';

const mockedQuantize = vi.mocked(quantizeNotes);
const mockedQuantizeTransformer = vi.mocked(quantizeMidiNotes);
const mockedPrepare = vi.mocked(prepareMidiNoteTransformUndo);

beforeEach(() => {
    vi.clearAllMocks();
    trackStore.set(structuredClone(defaultTrackState));
});

afterEach(() => {
    trackStore.set(structuredClone(defaultTrackState));
});

describe('handleQuantizeNotes — execute', () => {
    it('calls quantizeNotes with clipId, gridSize, strength, swing', () => {
        mockedQuantize.mockReturnValue(true);
        const result = handleQuantizeNotes.execute({
            type: 'quantizeNotes',
            payload: { clipId: 'c1', gridSize: 0.25, strength: 1, swing: 0 },
        });
        expect(mockedQuantize).toHaveBeenCalledWith('c1', 0.25, 1, 0);
        expect(result).toEqual({ status: 'written' });
    });

    it('passes noteIds through to quantizeNotes when provided', () => {
        mockedQuantize.mockReturnValue(true);
        const result = handleQuantizeNotes.execute({
            type: 'quantizeNotes',
            payload: { clipId: 'c1', gridSize: 0.25, strength: 1, swing: 0, noteIds: ['n1', 'n2'] },
        });
        expect(mockedQuantize).toHaveBeenCalledWith('c1', 0.25, 1, 0, ['n1', 'n2']);
        expect(result).toEqual({ status: 'written' });
    });

    it('returns no-write when quantizeNotes returns false', () => {
        mockedQuantize.mockReturnValue(false);
        const result = handleQuantizeNotes.execute({
            type: 'quantizeNotes',
            payload: { clipId: 'c1', gridSize: 0.25, strength: 1, swing: 0 },
        });
        expect(result).toEqual({ status: 'no-write' });
    });
});

describe('handleQuantizeNotes — describe', () => {
    it('delegates to prepareMidiNoteTransformUndo and returns description', () => {
        const result = handleQuantizeNotes.describe({
            type: 'quantizeNotes',
            payload: { clipId: 'c1', gridSize: 0.25, strength: 1, swing: 0 },
        });
        expect(mockedPrepare).toHaveBeenCalled();
        expect(result.label).toBe('Quantize notes');
        expect(result.inverseAction?.type).toBe('restoreMidiClipNotes');
    });

    it('uses selection-scoped label when noteIds is non-empty', () => {
        handleQuantizeNotes.describe({
            type: 'quantizeNotes',
            payload: { clipId: 'c1', gridSize: 0.25, strength: 1, swing: 0, noteIds: ['n1'] },
        });
        const prepareCall = mockedPrepare.mock.calls[0];
        expect(prepareCall?.[0]?.label).toBe('Quantize selected notes');
    });

    it('passes transform callback to prepareMidiNoteTransformUndo that calls quantizeMidiNotes with noteIds', () => {
        handleQuantizeNotes.describe({
            type: 'quantizeNotes',
            payload: { clipId: 'c1', gridSize: 0.25, strength: 0.8, swing: 0.1, noteIds: ['n1', 'n2'] },
        });
        const prepareCall = mockedPrepare.mock.calls[0];
        const transform = prepareCall?.[0]?.transform;
        expect(transform).toBeDefined();

        const sampleNotes: MidiNote[] = [
            {
                id: 'n1',
                pitch: 60,
                startBeat: 0,
                duration: 1,
                velocity: 100,
                probability: 100,
                pressure: 0,
                slide: 0,
                pitchBend: 0,
            },
        ];
        transform?.(sampleNotes);
        expect(mockedQuantizeTransformer).toHaveBeenCalledWith({
            notes: sampleNotes,
            gridSize: 0.25,
            strength: 0.8,
            swing: 0.1,
            noteIds: ['n1', 'n2'],
            gridOriginBeat: 0,
        });
    });

    it('passes transform callback to prepareMidiNoteTransformUndo that calls quantizeMidiNotes without noteIds', () => {
        handleQuantizeNotes.describe({
            type: 'quantizeNotes',
            payload: { clipId: 'c1', gridSize: 0.5, strength: 1, swing: 0 },
        });
        const prepareCall = mockedPrepare.mock.calls[0];
        const transform = prepareCall?.[0]?.transform;
        expect(transform).toBeDefined();

        const sampleNotes: MidiNote[] = [];
        transform?.(sampleNotes);
        expect(mockedQuantizeTransformer).toHaveBeenCalledWith({
            notes: sampleNotes,
            gridSize: 0.5,
            strength: 1,
            swing: 0,
            noteIds: undefined,
            gridOriginBeat: 0,
        });
    });

    it('passes the clip song grid origin when clip c1 is placed at startBeat 5.37 in trackStore', () => {
        const track = {
            ...createTrack({ id: 'track-1', kind: 'midi', name: 'MIDI', withoutDefaultDevice: true }),
            clips: [
                {
                    id: 'c1',
                    trackId: 'track-1',
                    name: 'Clip 1',
                    type: 'midi' as const,
                    startBeat: 5.37,
                    endBeat: 9.37,
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    gain: 1,
                    color: '#00aaff',
                    locked: false,
                    muted: false,
                },
            ],
        };
        trackStore.set({ ...defaultTrackState, tracks: [track] });

        handleQuantizeNotes.describe({
            type: 'quantizeNotes',
            payload: { clipId: 'c1', gridSize: 0.25, strength: 1, swing: 0 },
        });
        const prepareCall = mockedPrepare.mock.calls[0];
        const transform = prepareCall?.[0]?.transform;
        expect(transform).toBeDefined();

        const sampleNotes: MidiNote[] = [];
        transform?.(sampleNotes);
        expect(mockedQuantizeTransformer).toHaveBeenCalledWith({
            notes: sampleNotes,
            gridSize: 0.25,
            strength: 1,
            swing: 0,
            noteIds: undefined,
            gridOriginBeat: 5.37,
        });
    });
});

describe('handleQuantizeNotes — isNoop', () => {
    it('delegates to prepareMidiNoteTransformUndo and returns isNoop', () => {
        mockedPrepare.mockReturnValue({ description: { label: 'X' }, isNoop: true });
        expect(
            handleQuantizeNotes.isNoop!({
                type: 'quantizeNotes',
                payload: { clipId: 'c1', gridSize: 0.25, strength: 1, swing: 0 },
            })
        ).toBe(true);
    });
});
