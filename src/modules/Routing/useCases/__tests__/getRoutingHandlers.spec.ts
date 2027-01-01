import { describe, it, expect } from 'vitest';

import { getRoutingHandlers } from '../getRoutingHandlers';

describe('getRoutingHandlers', () => {
    it('registers the reversible return action', () => {
        const handlers = getRoutingHandlers();

        expect(handlers.setClapAuxReturn.undoable).toBe(true);
    });
});
