import { openProjectResource, toggleUndoHistory } from '#/modules/WorkspaceShell/useCases';

import { type CallableCommandEntry } from '../searchCommandRegistry';

type ProjectResource = Parameters<typeof openProjectResource>[0];

function openResource(resource: ProjectResource) {
    return (onCommitted?: () => void): void => {
        openProjectResource(resource);
        onCommitted?.();
    };
}

/** The undo history toggle, and the project links that the status bar's Audio status card also offers. */
export const helpCommands: CallableCommandEntry[] = [
    {
        id: 'toggle-undo-history',
        label: 'Toggle Undo History',
        description: 'Show or hide the undo history panel',
        category: 'View',
        action: (onCommitted?: () => void) => {
            toggleUndoHistory();
            onCommitted?.();
        },
    },
    {
        id: 'open-third-party-licenses',
        label: 'Third-party Licenses',
        description: 'Open the third-party licenses and source notice',
        category: 'App',
        action: openResource('licenses'),
    },
    {
        id: 'open-source-code',
        label: 'Source Code',
        description: 'Open the Sourdaw source repository',
        category: 'App',
        action: openResource('source'),
    },
    {
        id: 'open-discussions',
        label: 'Discussions',
        description: 'Open the Sourdaw discussions',
        category: 'App',
        action: openResource('discussions'),
    },
    {
        id: 'report-bug',
        label: 'Report a Bug',
        description: 'Open the bug report page',
        category: 'App',
        action: openResource('bugReport'),
    },
];
