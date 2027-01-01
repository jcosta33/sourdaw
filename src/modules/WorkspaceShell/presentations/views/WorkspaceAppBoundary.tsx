import { type ReactElement, type ReactNode } from 'react';

import { ErrorBoundary } from '../components/ErrorBoundary';

import { UnlitTitleStrip } from './Transport/UnlitTitleStrip';

type WorkspaceAppBoundaryProps = {
    children: ReactNode;
};

export const WorkspaceAppBoundary = ({ children }: WorkspaceAppBoundaryProps): ReactElement => {
    return (
        <ErrorBoundary variant="page" titleStrip={<UnlitTitleStrip />}>
            {children}
        </ErrorBoundary>
    );
};
