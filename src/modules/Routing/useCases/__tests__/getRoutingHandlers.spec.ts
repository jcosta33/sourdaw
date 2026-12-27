import { describe, it, expect } from 'vitest';

import { handleToggleNodeView } from '../../handlers/nodeView/handleToggleNodeView';
import { getRoutingHandlers } from '../getRoutingHandlers';

describe('getRoutingHandlers', () => {
    it('registers the reversible return action and node view actions', () => {
        const handlers = getRoutingHandlers();

        expect(handlers.setClapAuxReturn.undoable).toBe(true);
        expect(handlers.toggleNodeView).toBe(handleToggleNodeView);
    });
});
