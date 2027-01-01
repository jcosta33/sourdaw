import { createElement } from 'react';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { expect, vi } from 'vitest';

import { BranchManagerDialog } from '#/modules/CrdtDocument/presentations/views';
import { branchStore } from '#/modules/CrdtDocument/stores';

/**
 * A user's own fork and switch, through the branch manager dialog. It lives here because a use case
 * spec may not import presentation code.
 */

function activeBranchName(): string | undefined {
    const state = branchStore.value;
    return state?.branches.find((branch) => branch.branchId === state.activeBranchId)?.name;
}

export function openBranchManager(): void {
    render(createElement(BranchManagerDialog, { onClose: () => undefined }));
}

export function closeBranchManager(): void {
    cleanup();
}

/** Forking lands on the new branch. */
export async function forkInBranchManager(name: string): Promise<void> {
    fireEvent.change(screen.getByLabelText('New branch name'), { target: { value: name } });
    fireEvent.click(screen.getByRole('button', { name: 'Create branch' }));
    // The store changes before the fork transition finishes, and another
    // transition is refused until it does. The cleared field also waits for
    // the dialog's operation to complete.
    await vi.waitFor(
        () => {
            expect(activeBranchName()).toBe(name);
            expect(screen.getByLabelText('New branch name')).toHaveValue('');
        },
        { timeout: 4_000 }
    );
}

export async function switchInBranchManager(name: string): Promise<void> {
    fireEvent.click(screen.getByRole('button', { name: `Switch to ${name}` }));
    await vi.waitFor(() => expect(activeBranchName()).toBe(name), { timeout: 4_000 });
}
