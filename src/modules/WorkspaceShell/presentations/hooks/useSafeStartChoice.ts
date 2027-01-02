import { useRef } from 'react';

import { logger } from '#/infra/logger/appLogger';
import { type PluginSafeStartPolicy } from '#/modules/PluginHost/stores';
import { setPluginSafeStartPolicy } from '#/modules/PluginHost/useCases';
import { projectLoadFailureStore, projectStore, type ProjectLoadFailureState } from '#/modules/Project/stores';
import {
    finishProjectLoading,
    getNewerProjectVersionMessage,
    getRecentProjects,
    isNewerProjectVersionError,
    reportProjectLoadFailure,
} from '#/modules/Project/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type SafeStartPromptState } from '../../models/SafeStartPrompt';
import { dismissSafeStartLaunchState } from '../../useCases/safeStart/dismissSafeStartLaunchState';
import { openBootProjectWithSafeStart } from '../../useCases/safeStart/openBootProjectWithSafeStart';

export type SafeStartChoiceHandlers = {
    onOpenWithoutPlugins: () => void;
    onOpenWithoutCrashingPlugins: () => void;
    onOpenNormally: () => void;
    onGoToStartScreen: () => void;
};

function reportSafeStartLoadFailure(message: string, prompt: SafeStartPromptState | null): void {
    if (projectLoadFailureStore.value !== null) {
        return;
    }
    const project = projectStore.value;
    const fallbackProjectId = project?.initialized ? project.projectId : getRecentProjects()[0]?.projectId;
    const projectId = prompt?.projectId ?? fallbackProjectId;
    const failure: ProjectLoadFailureState = {
        message,
        projectName: prompt?.projectName ?? project?.name ?? 'Untitled Project',
    };
    if (projectId) {
        failure.projectId = projectId;
    }
    reportProjectLoadFailure(failure);
}

async function runSafeStartProjectOpen(
    policy: PluginSafeStartPolicy,
    prompt: SafeStartPromptState | null
): Promise<void> {
    await dismissSafeStartLaunchState();
    try {
        const recent = getRecentProjects()[0];
        await openBootProjectWithSafeStart({
            policy,
            projectId: prompt?.projectId ?? recent?.projectId,
            projectName: prompt?.projectName ?? recent?.name,
            shouldContinue: () => true,
        });
    } catch (error) {
        if (isNewerProjectVersionError(error)) {
            logger.warn('Refused newer project version during safe-start initialization', error);
            finishProjectLoading();
            notifyUser(getNewerProjectVersionMessage(), 'error');
            return;
        }
        logger.error(new Error('Safe-start project open failed', { cause: error }));
        const message = 'App failed to load — please reload the page.';
        notifyUser(message, 'error');
        reportSafeStartLoadFailure(message, prompt);
    }
}

export function useSafeStartChoice(prompt: SafeStartPromptState | null): SafeStartChoiceHandlers {
    const submittingRef = useRef(false);

    const onOpenWithoutPlugins = (): void => {
        if (submittingRef.current) {
            return;
        }
        submittingRef.current = true;
        void runSafeStartProjectOpen({ mode: 'skip-all' }, prompt);
    };

    const onOpenWithoutCrashingPlugins = (): void => {
        if (submittingRef.current) {
            return;
        }
        submittingRef.current = true;
        const loadingPlugins = prompt?.loadingPlugins ?? [];
        if (loadingPlugins.length === 0) {
            void runSafeStartProjectOpen({ mode: 'skip-all' }, prompt);
            return;
        }
        void runSafeStartProjectOpen(
            {
                mode: 'skip-plugins',
                skippedPluginIds: [...new Set(loadingPlugins.map((entry) => entry.pluginId))],
                skippedPluginNames: [...new Set(loadingPlugins.map((entry) => entry.pluginName))],
            },
            prompt
        );
    };

    const onOpenNormally = (): void => {
        if (submittingRef.current) {
            return;
        }
        submittingRef.current = true;
        void runSafeStartProjectOpen({ mode: 'normal' }, prompt);
    };

    const onGoToStartScreen = (): void => {
        if (submittingRef.current) {
            return;
        }
        submittingRef.current = true;
        void (async () => {
            await dismissSafeStartLaunchState();
            setPluginSafeStartPolicy({ mode: 'normal' });
            finishProjectLoading();
        })();
    };

    return {
        onOpenWithoutPlugins,
        onOpenWithoutCrashingPlugins,
        onOpenNormally,
        onGoToStartScreen,
    };
}
