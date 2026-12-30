import { describe, expect, it } from 'vitest';

import { handleToggleNodeView } from '../handleToggleNodeView';

describe('handleToggleNodeView', () => {
    it('retains the legacy action label and non-undoable policy', () => {
        expect(handleToggleNodeView.describe({ type: 'toggleNodeView', payload: undefined })).toEqual({
            label: 'Toggle Node-Based View',
        });
        expect(handleToggleNodeView.undoable).toBe(false);
    });
});
