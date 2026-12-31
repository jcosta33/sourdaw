import { type ReactNode } from 'react';

import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { WorkspaceAppBoundary } from '../WorkspaceAppBoundary';

vi.mock('../../components/ErrorBoundary', () => ({
    ErrorBoundary: ({ children, titleStrip }: { children: ReactNode; titleStrip?: ReactNode }) => (
        <div data-testid="workspace-error-boundary">
            {titleStrip}
            {children}
        </div>
    ),
}));

vi.mock('../Transport/UnlitTitleStrip', () => ({
    UnlitTitleStrip: () => <div data-testid="title-strip" />,
}));

describe('WorkspaceAppBoundary', () => {
    it('should render children through the Workspace error boundary', () => {
        render(
            <WorkspaceAppBoundary>
                <span>Workspace child</span>
            </WorkspaceAppBoundary>
        );

        expect(screen.getByTestId('workspace-error-boundary')).toBeInTheDocument();
        expect(screen.getByText('Workspace child')).toBeInTheDocument();
    });

    it('gives the crash screen the strip that moves the window', () => {
        render(
            <WorkspaceAppBoundary>
                <span>Workspace child</span>
            </WorkspaceAppBoundary>
        );

        expect(screen.getByTestId('workspace-error-boundary')).toContainElement(screen.getByTestId('title-strip'));
    });
});
