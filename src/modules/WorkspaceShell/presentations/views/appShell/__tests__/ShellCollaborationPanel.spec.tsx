import { type ReactElement } from 'react';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { defaultWorkspaceState, workspaceStore } from '../../../../stores/workspaceStore';
import { useWorkspaceState } from '../../../hooks/useWorkspaceState';
import { CollaborationButton } from '../../StatusBarReadouts';
import { ShellCollaborationPanel } from '../AppShellDialogs';

// The page order of the app: the panel's layer comes before the status bar's key.
const PanelAndKey = (): ReactElement => {
    const { collaborationPanelOpen } = useWorkspaceState();
    return (
        <>
            <ShellCollaborationPanel open={collaborationPanelOpen} />
            <CollaborationButton />
        </>
    );
};

function collaborationKey(): HTMLElement {
    return screen.getByTestId('toggle-collaboration');
}

function findPanel(): Promise<HTMLElement> {
    return screen.findByRole('dialog', { name: 'Collaborate' }, { timeout: 5000 });
}

describe('ShellCollaborationPanel focus', () => {
    afterEach(() => {
        cleanup();
        workspaceStore.set(structuredClone(defaultWorkspaceState));
    });

    // jsdom answers `:focus-visible` for whatever has focus. A key press leaves the key focused.
    it('takes focus when a key opens it, and gives it back to that key when Escape closes it', async () => {
        render(<PanelAndKey />);
        collaborationKey().focus();
        fireEvent.click(collaborationKey());

        const panel = await findPanel();
        await waitFor(() => {
            expect(panel).toHaveFocus();
        });
        fireEvent.keyDown(panel, { key: 'Escape' });

        expect(panel).not.toBeInTheDocument();
        expect(collaborationKey()).toHaveFocus();
    });

    // A browser shows no focus outline on a button the mouse pressed. jsdom gets there by not focusing it.
    it('leaves focus where it is when the mouse opens it', async () => {
        render(<PanelAndKey />);
        fireEvent.click(collaborationKey());

        const panel = await findPanel();

        expect(panel).not.toHaveFocus();
        expect(document.body).toHaveFocus();
    });
});
