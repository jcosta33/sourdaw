import { beforeEach, describe, expect, it, vi } from 'vitest';

import { helpCommands } from '../HelpCommands';

const openProjectResourceMock = vi.hoisted(() => vi.fn());
const toggleUndoHistoryMock = vi.hoisted(() => vi.fn());

vi.mock('#/modules/WorkspaceShell/useCases', () => ({
    openProjectResource: openProjectResourceMock,
    toggleUndoHistory: toggleUndoHistoryMock,
}));

function runCommand(id: string, onCommitted: () => void): void {
    const action = helpCommands.find((command) => command.id === id)?.action;
    if (typeof action !== 'function') {
        throw new TypeError(`no callable command "${id}"`);
    }
    action(onCommitted);
}

describe('helpCommands', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it.each([
        ['open-third-party-licenses', 'licenses'],
        ['open-source-code', 'source'],
        ['open-discussions', 'discussions'],
        ['report-bug', 'bugReport'],
    ])('%s opens the %s resource and reports the commit', (id, resource) => {
        const onCommitted = vi.fn();

        runCommand(id, onCommitted);

        expect(openProjectResourceMock).toHaveBeenCalledExactlyOnceWith(resource);
        expect(onCommitted).toHaveBeenCalledOnce();
    });

    it('toggles the undo history panel, asking for keyboard focus', () => {
        const onCommitted = vi.fn();

        runCommand('toggle-undo-history', onCommitted);

        expect(toggleUndoHistoryMock).toHaveBeenCalledExactlyOnceWith({ openedFrom: 'undo' });
        expect(onCommitted).toHaveBeenCalledOnce();
    });
});
