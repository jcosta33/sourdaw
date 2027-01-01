import { type ReactElement } from 'react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

import { toggleChatPanel } from '../../../useCases/togglePanel/panelToggles/toggleChatPanel';
import { toggleInspector } from '../../../useCases/togglePanel/panelToggles/toggleInspector';
import { toggleMixer } from '../../../useCases/togglePanel/panelToggles/toggleMixer';
import { toggleSidebar } from '../../../useCases/togglePanel/panelToggles/toggleSidebar';
import { useShortcutLabel } from '../../hooks/useShortcutLabel';

import { ViewMenu, type PanelKeyEntry } from './ViewMenu';

type PanelTogglesProps = {
    sidebarOpen: boolean;
    inspectorOpen: boolean;
    mixerOpen: boolean;
    chatPanelOpen: boolean;
    trackListOpen: boolean;
    virtualKeyboardOpen: boolean;
    dualViewOpen: boolean;
    /** The bar has no room for the four keys, so the View menu holds them. */
    keysInMenu?: boolean;
};

const PanelKey = ({ entry }: { entry: PanelKeyEntry }): ReactElement => {
    const shortcut = useShortcutLabel(entry.shortcutId);

    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    variant="default"
                    size="bar"
                    aria-label={entry.accessibleName}
                    aria-pressed={entry.pressed}
                    onClick={entry.onToggle}
                    data-onboarding={entry.onboardingAnchor}
                    data-testid={entry.testId}
                >
                    {entry.label}
                </Button>
            </TooltipTrigger>
            <TooltipContent>
                {entry.tooltip}
                {shortcut === undefined ? null : ` (${shortcut})`}
            </TooltipContent>
        </Tooltip>
    );
};

export const PanelToggles = ({
    sidebarOpen,
    inspectorOpen,
    mixerOpen,
    chatPanelOpen,
    trackListOpen,
    virtualKeyboardOpen,
    dualViewOpen,
    keysInMenu = false,
}: PanelTogglesProps): ReactElement => {
    const panelKeys: PanelKeyEntry[] = [
        {
            label: 'Browser',
            accessibleName: 'Toggle browser',
            tooltip: 'Toggle Browser',
            testId: 'toggle-browser',
            shortcutId: 'workspace.toggleSidebar',
            pressed: sidebarOpen,
            onToggle: toggleSidebar,
        },
        {
            label: 'Mixer',
            accessibleName: 'Mixer: toggle bottom dock',
            tooltip: 'Toggle Bottom Dock',
            testId: 'toggle-bottom-dock',
            shortcutId: 'workspace.toggleMixer',
            pressed: mixerOpen,
            onToggle: toggleMixer,
            onboardingAnchor: 'mixer-button',
        },
        {
            label: 'Inspector',
            accessibleName: 'Toggle inspector',
            tooltip: 'Toggle Inspector',
            testId: 'toggle-inspector',
            shortcutId: 'workspace.toggleInspector',
            pressed: inspectorOpen,
            onToggle: toggleInspector,
            onboardingAnchor: 'inspector-button',
        },
        {
            label: 'Agent',
            accessibleName: 'Agent: toggle AI chat panel',
            tooltip: 'Toggle AI Chat',
            testId: 'toggle-chat',
            shortcutId: 'workspace.toggleChatPanel',
            pressed: chatPanelOpen,
            onToggle: toggleChatPanel,
        },
    ];

    return (
        <Row shrink={false} className="gap-[7px]" role="group" aria-label="Panel toggles">
            {keysInMenu ? null : panelKeys.map((entry) => <PanelKey key={entry.testId} entry={entry} />)}
            <ViewMenu
                panelKeys={keysInMenu ? panelKeys : []}
                trackListOpen={trackListOpen}
                virtualKeyboardOpen={virtualKeyboardOpen}
                dualViewOpen={dualViewOpen}
            />
        </Row>
    );
};
