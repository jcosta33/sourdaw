import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../useCases/marker/sectionOperations/removeSection', () => ({
    removeSection: vi.fn(),
}));

vi.mock('../../../useCases/timelineQueries', () => ({
    getMarkerState: vi.fn(),
}));

import { removeSection } from '../../../useCases/marker/sectionOperations/removeSection';
import { getMarkerState } from '../../../useCases/timelineQueries';
import { handleRemoveSection } from '../handleRemoveSection';

const mockedRemove = vi.mocked(removeSection);
const mockedGetState = vi.mocked(getMarkerState);

beforeEach(() => {
    vi.clearAllMocks();
});

describe('handleRemoveSection — execute', () => {
    it('calls removeSection with sectionId', async () => {
        mockedRemove.mockReturnValue(true);
        await handleRemoveSection.execute({ type: 'removeSection', payload: { sectionId: 's1' } });
        expect(mockedRemove).toHaveBeenCalledWith('s1');
    });

    it('returns no-write when section not found', () => {
        mockedRemove.mockReturnValue(false);
        const result = handleRemoveSection.execute({ type: 'removeSection', payload: { sectionId: 's1' } });
        expect(result).toEqual({ status: 'no-write' });
    });
});

describe('handleRemoveSection — describe', () => {
    it('returns detailed label with section name and beat range when found', () => {
        mockedGetState.mockReturnValue({
            markers: [],
            sections: [{ id: 's1', name: 'Verse', startBeat: 0, endBeat: 16, color: '#fff' }],
        });
        const result = handleRemoveSection.describe({ type: 'removeSection', payload: { sectionId: 's1' } });
        expect(result.label).toContain('Verse');
        expect(result.label).toContain('0');
        expect(result.label).toContain('16');
    });

    it('returns generic label when section not found', () => {
        mockedGetState.mockReturnValue({ markers: [], sections: [] });
        const result = handleRemoveSection.describe({ type: 'removeSection', payload: { sectionId: 's1' } });
        expect(result.label).toBe('Remove section');
        expect(result.inverseAction).toBeNull();
    });

    it('returns inverse addSection with section data when found', () => {
        mockedGetState.mockReturnValue({
            markers: [],
            sections: [{ id: 's1', name: 'Chorus', startBeat: 8, endBeat: 24, color: '#0f0' }],
        });
        const result = handleRemoveSection.describe({ type: 'removeSection', payload: { sectionId: 's1' } });
        expect(result.inverseAction?.type).toBe('addSection');
        const payload = (
            result.inverseAction as {
                payload: { name: string; startBeat: number; endBeat: number; sectionId: string; color: string };
            }
        ).payload;
        expect(payload.name).toBe('Chorus');
        expect(payload.startBeat).toBe(8);
        expect(payload.endBeat).toBe(24);
        expect(payload.sectionId).toBe('s1');
    });

    it('puts the removed section live list slot in the inverse payload', () => {
        mockedGetState.mockReturnValue({
            markers: [],
            sections: [
                { id: 's0', name: 'Intro', startBeat: 0, endBeat: 8, color: '#111' },
                { id: 's1', name: 'Chorus', startBeat: 8, endBeat: 24, color: '#0f0' },
                { id: 's2', name: 'Outro', startBeat: 24, endBeat: 32, color: '#222' },
            ],
        });
        const result = handleRemoveSection.describe({ type: 'removeSection', payload: { sectionId: 's1' } });
        expect(result.inverseAction).toEqual({
            type: 'addSection',
            payload: {
                startBeat: 8,
                endBeat: 24,
                name: 'Chorus',
                sectionId: 's1',
                color: '#0f0',
                index: 1,
                beforeId: 's2',
                afterId: 's0',
                expectedAbsent: true,
            },
        });
    });
});
