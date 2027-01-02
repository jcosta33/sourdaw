import { type ReactElement, useId } from 'react';

import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '#/components/ui/dialog';
import { cn } from '#/utils/Styles/cn';
import { LIFTED_SURFACE_CLASS_NAME } from '#/utils/UI/liftedSurface';

import { type SafeStartPluginSummary, type SafeStartPromptState } from '../../models/SafeStartPrompt';

export type SafeStartDialogProps = {
    prompt: SafeStartPromptState;
    onOpenWithoutPlugins: () => void;
    onOpenWithoutCrashingPlugins: () => void;
    onOpenNormally: () => void;
    onGoToStartScreen: () => void;
    onSaveDiagnosticReport?: () => void;
};

function uniquePluginNames(plugins: readonly SafeStartPluginSummary[]): string[] {
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();
    const names: string[] = [];
    for (const plugin of plugins) {
        if (seenIds.has(plugin.pluginId)) {
            continue;
        }
        seenIds.add(plugin.pluginId);
        if (!seenNames.has(plugin.pluginName)) {
            seenNames.add(plugin.pluginName);
            names.push(plugin.pluginName);
        }
    }
    return names;
}

function formatPluginList(plugins: readonly SafeStartPluginSummary[]): string {
    const uniqueNames = uniquePluginNames(plugins);
    const first = uniqueNames[0];
    if (!first) {
        return 'a plug-in';
    }
    if (uniqueNames.length === 1) {
        return first;
    }
    const second = uniqueNames[1];
    if (uniqueNames.length === 2 && second) {
        return `${first} and ${second}`;
    }
    return `${first} and ${String(uniqueNames.length - 1)} other plug-ins`;
}

function describePrompt(prompt: SafeStartPromptState): string {
    const preservationNote =
        'Opening without plug-ins keeps every plug-in, its settings, and its automation intact so you can turn them back on individually.';
    if (prompt.reason === 'user-requested') {
        return `Safe Start was requested for this launch. ${preservationNote}`;
    }
    const pluginLabel = prompt.loadingPlugins.length > 0 ? formatPluginList(prompt.loadingPlugins) : null;
    const isOpeningProject = prompt.projectOpen !== false && prompt.projectName !== undefined;
    if (pluginLabel && isOpeningProject) {
        return `Sourdaw ended unexpectedly while opening “${prompt.projectName}” and loading ${pluginLabel}. ${preservationNote}`;
    }
    if (pluginLabel) {
        return `Sourdaw ended unexpectedly while loading ${pluginLabel}. ${preservationNote}`;
    }
    if (prompt.projectName) {
        return `Sourdaw ended unexpectedly while opening “${prompt.projectName}”. ${preservationNote}`;
    }
    return `Sourdaw ended unexpectedly during the previous session. ${preservationNote}`;
}

export const SafeStartDialog = ({
    prompt,
    onOpenWithoutPlugins,
    onOpenWithoutCrashingPlugins,
    onOpenNormally,
    onGoToStartScreen,
    onSaveDiagnosticReport,
}: SafeStartDialogProps): ReactElement => {
    const descriptionId = useId();
    const hasLoadingPlugins = prompt.loadingPlugins.length > 0;
    const pluginButtonLabel = hasLoadingPlugins ? `Open without ${formatPluginList(prompt.loadingPlugins)}` : null;

    return (
        <Dialog open>
            <DialogContent
                frame="none"
                showCloseButton={false}
                aria-describedby={descriptionId}
                onEscapeKeyDown={(event) => event.preventDefault()}
                onInteractOutside={(event) => event.preventDefault()}
                className={cn(
                    'w-[480px] sm:max-w-[calc(100%-2rem)] max-h-[calc(100dvh-2rem)] overflow-y-auto gap-0 p-7',
                    LIFTED_SURFACE_CLASS_NAME
                )}
            >
                <DialogTitle className="text-heading leading-[28px] text-text-primary">Safe Start</DialogTitle>
                <DialogDescription
                    id={descriptionId}
                    className="mt-3 text-[13px] leading-5 text-pretty text-text-secondary"
                >
                    {describePrompt(prompt)}
                </DialogDescription>

                <Stack data-slot="dialog-footer" gap={2} className="mt-6 w-full">
                    {pluginButtonLabel ? (
                        <Button
                            variant="primary"
                            size="lg"
                            type="button"
                            fullWidth
                            onClick={onOpenWithoutCrashingPlugins}
                        >
                            {pluginButtonLabel}
                        </Button>
                    ) : null}
                    <Button
                        variant={hasLoadingPlugins ? 'default' : 'primary'}
                        size="lg"
                        type="button"
                        fullWidth
                        onClick={onOpenWithoutPlugins}
                    >
                        Open without plug-ins
                    </Button>
                    <Button variant="default" size="lg" type="button" fullWidth onClick={onOpenNormally}>
                        Open normally
                    </Button>
                    <Button variant="ghost" size="lg" type="button" fullWidth onClick={onGoToStartScreen}>
                        Go to start screen
                    </Button>
                    {prompt.reason === 'crash' && onSaveDiagnosticReport !== undefined ? (
                        <Button variant="ghost" size="lg" type="button" fullWidth onClick={onSaveDiagnosticReport}>
                            Save diagnostic report…
                        </Button>
                    ) : null}
                </Stack>
            </DialogContent>
        </Dialog>
    );
};
