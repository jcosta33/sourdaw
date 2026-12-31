import { type ReactElement } from 'react';

import { Monitor, Plus } from 'lucide-react';

import { DawMenuDisabledRow, DawMenuSectionLabel, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { useStore } from '#/infra/store/useStore';
import { executeAddDeviceAction, getPlatformPlugins } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { pluginScanStore, defaultPluginScanState } from '#/modules/PluginHost/stores';
import { isSupportedPluginFormat } from '#/modules/PluginHost/useCases';
import { getPlatformCapabilities, DISABLED_REASONS } from '#/utils/platformCapabilities';
import { cn } from '#/utils/Styles/cn';
import { MENU_PANEL_CLASS_NAME } from '#/utils/Styles/menuShape';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';
import { menuBtnClass } from '#/utils/UI/contextMenuStyles';

import { claimRemoveKey } from './claimRemoveKey';

type BuiltinDeviceItemsProps = {
    trackId: string;
    label: string;
    plugins: ReturnType<typeof getPlatformPlugins>;
};

const BuiltinDeviceItems = ({ trackId, label, plugins }: BuiltinDeviceItemsProps): ReactElement => (
    <>
        <DawMenuSectionLabel>{label}</DawMenuSectionLabel>
        {plugins.map((plugin) => (
            <DropdownMenuItem
                key={plugin.id}
                className={cn(menuBtnClass, 'text-foreground')}
                onSelect={() => {
                    // The action boundary makes the add one undoable Automerge transaction, and it
                    // consumes the committed-degraded rejection of a runtime that cannot realize it.
                    void executeAddDeviceAction(trackId, plugin.id);
                }}
            >
                {plugin.name}
            </DropdownMenuItem>
        ))}
    </>
);

const ExternalDeviceItems = ({ trackId }: { trackId: string }): ReactElement => {
    const scanState = useStore(pluginScanStore, defaultPluginScanState);
    const { hasNativePlugins } = getPlatformCapabilities();
    const supportedPlugins = scanState.scannedPlugins.filter((plugin) => isSupportedPluginFormat(plugin.format));

    if (!hasNativePlugins || supportedPlugins.length === 0) {
        return (
            <Tooltip>
                <TooltipTrigger asChild>
                    <DawMenuDisabledRow
                        icon={<Monitor className="size-3 shrink-0 text-label-unavailable" aria-hidden="true" />}
                    >
                        <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>
                            {hasNativePlugins ? 'No plugins found — scan first' : 'Desktop app required'}
                        </span>
                    </DawMenuDisabledRow>
                </TooltipTrigger>
                <TooltipContent side="left">
                    {hasNativePlugins
                        ? 'Scan for plugins in Preferences → Plugin Paths'
                        : DISABLED_REASONS.nativePlugins}
                </TooltipContent>
            </Tooltip>
        );
    }

    return (
        <div className="max-h-32 overflow-y-auto">
            {supportedPlugins.map((plugin) => (
                <DropdownMenuItem
                    key={plugin.id}
                    className={cn(menuBtnClass, 'justify-between text-foreground')}
                    onSelect={() => {
                        void executeUserAppAction({
                            type: 'loadExternalPlugin',
                            payload: { pluginId: plugin.id, trackId },
                        });
                    }}
                >
                    <span className="truncate">{plugin.name}</span>
                    <span className="ml-1 shrink-0 rounded bg-muted px-1 py-px text-[11px] uppercase text-muted-foreground">
                        {plugin.format}
                    </span>
                </DropdownMenuItem>
            ))}
        </div>
    );
};

export const AddDeviceMenu = ({ trackId }: { trackId: string }): ReactElement => {
    const platformPlugins = getPlatformPlugins();
    const effectPlugins = platformPlugins.filter((plugin) => plugin.category === 'effect');
    const utilityPlugins = platformPlugins.filter((plugin) => plugin.category === 'utility');
    const analyzerPlugins = platformPlugins.filter((plugin) => plugin.category === 'analyzer');

    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button
                    size="icon-sm"
                    aria-label="Add device"
                    aria-haspopup="menu"
                    data-testid="add-device-button"
                    data-device-add=""
                    onKeyDown={claimRemoveKey}
                >
                    <Plus className="size-4" />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
                align="end"
                sideOffset={4}
                aria-label="Add device"
                className={cn('daw-floating-surface w-48 p-0', MENU_PANEL_CLASS_NAME)}
            >
                <BuiltinDeviceItems trackId={trackId} label="Effects" plugins={effectPlugins} />
                <DawMenuSeparator />
                <BuiltinDeviceItems trackId={trackId} label="Utility" plugins={utilityPlugins} />
                {analyzerPlugins.length > 0 ? (
                    <>
                        <DawMenuSeparator />
                        <BuiltinDeviceItems trackId={trackId} label="Analyzer" plugins={analyzerPlugins} />
                    </>
                ) : null}
                <DawMenuSeparator />
                <DawMenuSectionLabel>External</DawMenuSectionLabel>
                <ExternalDeviceItems trackId={trackId} />
            </DropdownMenuContent>
        </DropdownMenu>
    );
};
