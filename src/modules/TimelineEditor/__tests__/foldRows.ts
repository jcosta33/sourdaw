import { type ReactElement } from 'react';

import { fireEvent, render, type RenderOptions, type RenderResult } from '@testing-library/react';

/** Opens every closed Inspector fold row, as a user does before reaching what the row holds. */
export function openFoldRows(): void {
    for (const header of document.querySelectorAll('[data-fold-row][aria-expanded="false"]')) {
        fireEvent.click(header);
    }
}

export function renderWithOpenRows(ui: ReactElement, options?: RenderOptions): RenderResult {
    const view = render(ui, options);
    openFoldRows();
    return view;
}
