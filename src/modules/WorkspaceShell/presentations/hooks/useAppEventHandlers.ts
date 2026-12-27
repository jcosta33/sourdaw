import { useEffect } from 'react';

import { type OpenPreferencesPayload } from '../../events/WorkspaceEvents';
import { onDialogOpenAllProjects } from '../../useCases/dialogs/onDialogOpenAllProjects';
import { onDialogOpenExport } from '../../useCases/dialogs/onDialogOpenExport';
import { onDialogOpenPreferences } from '../../useCases/dialogs/onDialogOpenPreferences';

type AppEventCallbacks = {
    onOpenAllProjects: () => void;
    onOpenExport: () => void;
    onOpenPreferences: (request: OpenPreferencesPayload) => void;
};

/**
 * Subscribes to typed EventBus events dispatched by menus and other parts of the app.
 */
export const useAppEventHandlers = ({
    onOpenAllProjects,
    onOpenExport,
    onOpenPreferences,
}: AppEventCallbacks): void => {
    useEffect(() => {
        const unsubs = [
            onDialogOpenAllProjects(() => onOpenAllProjects()),
            onDialogOpenExport(() => onOpenExport()),
            onDialogOpenPreferences((request) => onOpenPreferences(request)),
        ];
        return () => {
            for (const unsub of unsubs) {
                unsub();
            }
        };
    }, [onOpenAllProjects, onOpenExport, onOpenPreferences]);
};
