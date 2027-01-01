import { type ReactNode } from 'react';

import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { WorkspaceProjectLoadingFallback } from '../WorkspaceProjectLoadingFallback';

vi.mock('../../components/ProjectLoadingOverlay', () => ({
    ProjectLoadingOverlay: ({ titleStrip }: { titleStrip?: ReactNode }) => (
        <div data-testid="project-loading-overlay">
            {titleStrip}
            Project loading
        </div>
    ),
}));

vi.mock('../Transport/UnlitTitleStrip', () => ({
    UnlitTitleStrip: () => <div data-testid="title-strip" />,
}));

describe('WorkspaceProjectLoadingFallback', () => {
    it('should render the Workspace project loading overlay', () => {
        render(<WorkspaceProjectLoadingFallback />);
        expect(screen.getByTestId('project-loading-overlay')).toBeInTheDocument();
    });

    it('gives the overlay the strip that moves the window', () => {
        render(<WorkspaceProjectLoadingFallback />);

        expect(screen.getByTestId('project-loading-overlay')).toContainElement(screen.getByTestId('title-strip'));
    });
});
