import { type ReactElement } from 'react';

import { SlidersHorizontal } from 'lucide-react';

import { Button } from '#/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuShortcut,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { useStore } from '#/infra/store/useStore';
import { aiStore } from '#/modules/AiGeneration/stores';
import { toggleAiPanel } from '#/modules/AiGeneration/useCases';
import { isDesktopRuntime } from '#/utils/desktopRuntime';

import { checkForAppUpdate } from '../../../useCases/appUpdate/checkForAppUpdate';
import { openDiagnosticReportDialog } from '../../../useCases/dialogs/openDiagnosticReportDialog';
import { openPreferencesDialog } from '../../../useCases/dialogs/openPreferencesDialog';
import { openBrowserMacrosTab } from '../../../useCases/togglePanel/panelToggles/openBrowserMacrosTab';
import { toggleDualView } from '../../../useCases/togglePanel/panelToggles/toggleDualView';
import { toggleTrackList } from '../../../useCases/togglePanel/panelToggles/toggleTrackList';
import { toggleVirtualKeyboard } from '../../../useCases/togglePanel/panelToggles/toggleVirtualKeyboard';
import { useShortcutLabel } from '../../hooks/useShortcutLabel';

const CLEARS_PROJECT_BAR_OFFSET = 10;

/** One of the four panel keys, which the menu takes over where the bar has no room for them. */
export type PanelKeyEntry = {
    label: string;
    accessibleName: string;
    tooltip: string;
    testId: string;
    shortcutId: string;
    pressed: boolean;
    onToggle: () => void;
    onboardingAnchor?: string;
};

type ViewToggleProps = {
    label: string;
    checked: boolean;
    onToggle: () => void;
    testId: string;
    shortcutId: string;
};

const ViewToggle = ({ label, checked, onToggle, testId, shortcutId }: ViewToggleProps): ReactElement => {
    const shortcut = useShortcutLabel(shortcutId);

    return (
        <DropdownMenuCheckboxItem checked={checked} onCheckedChange={onToggle} data-testid={testId}>
            {label}
            <DropdownMenuShortcut>{shortcut}</DropdownMenuShortcut>
        </DropdownMenuCheckboxItem>
    );
};

const PreferencesEntry = (): ReactElement => {
    const shortcut = useShortcutLabel('project.openPreferencesDialog');

    return (
        <DropdownMenuItem onSelect={openPreferencesDialog} data-testid="toggle-preferences">
            Preferences…
            <DropdownMenuShortcut>{shortcut}</DropdownMenuShortcut>
        </DropdownMenuItem>
    );
};

const ViewMenuGenerateEntries = ({ isPanelOpen }: { isPanelOpen: boolean }): ReactElement => (
    <>
        <DropdownMenuSeparator />
        {/* Ticked while the panel is open, which choosing it again closes. */}
        <DropdownMenuCheckboxItem checked={isPanelOpen} onCheckedChange={toggleAiPanel} data-testid="toggle-generate">
            Generate…
        </DropdownMenuCheckboxItem>
        <DropdownMenuItem onSelect={openBrowserMacrosTab}>Macros…</DropdownMenuItem>
    </>
);

const ViewMenuFooterEntries = (): ReactElement => (
    <>
        <DropdownMenuSeparator />
        <PreferencesEntry />
        {isDesktopRuntime() ? (
            <DropdownMenuItem
                onSelect={() => {
                    void checkForAppUpdate({ manual: true });
                }}
                data-testid="check-for-updates"
            >
                Check for Updates…
            </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onSelect={openDiagnosticReportDialog} data-testid="save-diagnostic-report">
            Save Diagnostic Report…
        </DropdownMenuItem>
    </>
);

type ViewMenuProps = {
    panelKeys: PanelKeyEntry[];
    trackListOpen: boolean;
    virtualKeyboardOpen: boolean;
    dualViewOpen: boolean;
};

export const ViewMenu = ({
    panelKeys,
    trackListOpen,
    virtualKeyboardOpen,
    dualViewOpen,
}: ViewMenuProps): ReactElement => {
    const { isPanelOpen } = useStore<{ isPanelOpen: boolean }>(aiStore, { isPanelOpen: false });
    // The tour points here for what this menu holds: any key it has taken in, and the track list's switch.
    // The second name says the panel keys are in here, so that the tour can word its step for that.
    const menuAnchors = panelKeys.length > 0 ? ['view-menu', 'view-menu-keys'] : ['view-menu'];
    const onboardingAnchors = [...menuAnchors, ...panelKeys.flatMap((entry) => entry.onboardingAnchor ?? [])].join(' ');

    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button
                    variant="default"
                    size="icon-wide"
                    aria-label="View"
                    title="View"
                    data-onboarding={onboardingAnchors}
                    data-testid="view-menu"
                >
                    <SlidersHorizontal className="size-4" aria-hidden="true" />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
                align="end"
                sideOffset={CLEARS_PROJECT_BAR_OFFSET}
                loop
                aria-label="View"
                aria-labelledby={undefined}
                className="w-[236px]"
            >
                {panelKeys.map((entry) => (
                    <ViewToggle
                        key={entry.testId}
                        label={entry.label}
                        checked={entry.pressed}
                        onToggle={entry.onToggle}
                        testId={entry.testId}
                        shortcutId={entry.shortcutId}
                    />
                ))}
                {panelKeys.length > 0 ? <DropdownMenuSeparator /> : null}
                <ViewToggle
                    label="Track List"
                    checked={trackListOpen}
                    onToggle={toggleTrackList}
                    testId="toggle-track-list"
                    shortcutId="workspace.toggleTrackList"
                />
                <DropdownMenuCheckboxItem
                    checked={dualViewOpen}
                    onCheckedChange={toggleDualView}
                    data-testid="toggle-dual-view"
                >
                    Session beside Arrangement
                </DropdownMenuCheckboxItem>
                <ViewToggle
                    label="Virtual Keyboard"
                    checked={virtualKeyboardOpen}
                    onToggle={toggleVirtualKeyboard}
                    testId="toggle-virtual-keyboard"
                    shortcutId="workspace.toggleVirtualKeyboard"
                />
                <ViewMenuGenerateEntries isPanelOpen={isPanelOpen} />
                <ViewMenuFooterEntries />
            </DropdownMenuContent>
        </DropdownMenu>
    );
};
