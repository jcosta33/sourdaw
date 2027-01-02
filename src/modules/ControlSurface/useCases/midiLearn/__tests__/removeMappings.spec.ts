import { beforeEach, describe, expect, it, vi } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';

import { removeMappings } from '../removeMappings';

const executeUserAppActionBatch = vi.fn(() => Promise.resolve());

describe('removeMappings', () => {
    beforeEach(() => {
        executeUserAppActionBatch.mockClear();
        injectDependencies(removeMappings, { executeUserAppActionBatch });
    });

    it('does nothing when given an empty id list', () => {
        removeMappings([]);

        expect(executeUserAppActionBatch).not.toHaveBeenCalled();
    });

    it('dispatches a single ungrouped removeMidiMapping batch when given one id', () => {
        removeMappings(['m1']);

        expect(executeUserAppActionBatch).toHaveBeenCalledExactlyOnceWith(
            [{ type: 'removeMidiMapping', payload: { mappingId: 'm1' } }],
            undefined
        );
    });

    it('deduplicates repeated mapping ids before dispatching', () => {
        removeMappings(['m1', 'm1']);

        expect(executeUserAppActionBatch).toHaveBeenCalledExactlyOnceWith(
            [{ type: 'removeMidiMapping', payload: { mappingId: 'm1' } }],
            undefined
        );

        executeUserAppActionBatch.mockClear();
        removeMappings(['m1', 'm2', 'm1']);

        expect(executeUserAppActionBatch).toHaveBeenCalledExactlyOnceWith(
            [
                { type: 'removeMidiMapping', payload: { mappingId: 'm1' } },
                { type: 'removeMidiMapping', payload: { mappingId: 'm2' } },
            ],
            { groupLabel: 'Remove MIDI mappings' }
        );
    });

    it('dispatches an ordered grouped atomic batch for multiple distinct mapping ids', () => {
        removeMappings(['m1', 'm2', 'm3']);

        expect(executeUserAppActionBatch).toHaveBeenCalledExactlyOnceWith(
            [
                { type: 'removeMidiMapping', payload: { mappingId: 'm1' } },
                { type: 'removeMidiMapping', payload: { mappingId: 'm2' } },
                { type: 'removeMidiMapping', payload: { mappingId: 'm3' } },
            ],
            { groupLabel: 'Remove MIDI mappings' }
        );
    });
});
