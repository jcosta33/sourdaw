import { type ReactElement } from 'react';

import { createRootRouteWithContext, Outlet } from '@tanstack/react-router';

import { type queryClient } from '#/app/queryClient';
import { DawFailureScreen } from '#/components/daw/DawFailureScreen';
import { Button } from '#/components/ui/button';
import { AppShell, UnlitTitleStrip, WorkspaceMobileGate } from '#/modules/WorkspaceShell/presentations/views';

type AppRouterContext = {
    queryClient: typeof queryClient;
};

export const Route = createRootRouteWithContext<AppRouterContext>()({
    component: RootLayout,
    errorComponent: RootError,
});

export function RootLayout(): ReactElement {
    return (
        <WorkspaceMobileGate>
            <AppShell>
                <Outlet />
            </AppShell>
        </WorkspaceMobileGate>
    );
}

export function RootError(): ReactElement {
    return (
        <div className="h-screen w-screen">
            <DawFailureScreen
                title="Something went wrong"
                titleId="route-failure-title"
                note="An unexpected error occurred. Please reload the application."
                titleStrip={<UnlitTitleStrip />}
                actions={
                    <Button variant="primary" size="lg" type="button" onClick={() => window.location.reload()}>
                        Reload App
                    </Button>
                }
            />
        </div>
    );
}
