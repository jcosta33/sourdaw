import { type KeyboardEvent, type PointerEvent, type ReactElement } from 'react';

import { ExternalLink } from 'lucide-react';

import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Switch } from '#/components/ui/switch';
import { useStore } from '#/infra/store/useStore';
import { bypassDevice } from '#/modules/Arrangement/useCases';
import {
    defaultExternalPluginParameterState,
    defaultPluginScanState,
    externalPluginParameterStore,
    pluginScanStore,
} from '#/modules/PluginHost/stores';
import { findScannedPluginForDevice } from '#/modules/PluginHost/useCases';

import { type Device, type Track } from '../../../models/TrackViewTypes';
import { InspectorBody } from '../../components/Inspector/InspectorBody';

import { claimRemoveKey } from './claimRemoveKey';
import { type DeviceEditor, type DeviceHostState, type DeviceSlot, deriveDeviceSlot } from './deriveDeviceSlot';
import { DeviceViewHeader } from './DeviceViewHeader';
import { ExternalPluginParameterList } from './ExternalPluginParameterList';
import { resolveExternalPluginEditorAccess } from './resolveExternalPluginEditorAccess';
import { toggleDeviceEditor } from './toggleDeviceEditor';
import { useDeviceHostState } from './useDeviceHostState';

/** Delete and Backspace stay in this view, except in a text field, where they edit its text. */
function keepRemoveKeysFromApp(event: KeyboardEvent): void {
    const { target } = event;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        return;
    }
    claimRemoveKey(event);
}

/**
 * A slider keeps the browser from moving focus on a press, and focuses itself only when its value changes,
 * so the view takes focus on a press from outside it, and Delete stays here.
 */
function keepFocusInView(event: PointerEvent<HTMLElement>): void {
    const { currentTarget, target } = event;
    // A portal's events reach here through React though its elements lie outside the view.
    if (!(target instanceof Node) || !currentTarget.contains(target)) {
        return;
    }
    if (!currentTarget.contains(document.activeElement)) {
        currentTarget.focus({ preventScroll: true });
    }
}

const EditorKey = ({ deviceName, editor }: { deviceName: string; editor: DeviceEditor }): ReactElement => (
    <Button
        type="button"
        size="bar"
        lamp={false}
        aria-label={`${editor.isOpen ? 'Close' : 'Open'} editor for ${deviceName}`}
        aria-pressed={editor.isOpen}
        onClick={() => toggleDeviceEditor(editor)}
    >
        <ExternalLink aria-hidden="true" className="size-[13px]" />
        {editor.isOpen ? 'Close Editor' : 'Open Editor'}
    </Button>
);

function resolveBypassLabel(input: { safeStartDisabled: boolean; bypassed: boolean }): string {
    if (input.safeStartDisabled) {
        return 'Off (safe start)';
    }
    return input.bypassed ? 'Off' : 'On';
}

const BypassAndEditorRow = ({ device, slot }: { device: Device; slot: DeviceSlot }): ReactElement => {
    const switchDisabled = slot.safeStartDisabled || slot.unavailable;
    const switchChecked = !device.bypassed && !slot.safeStartDisabled;

    return (
        <Stack gap={2} className="mt-4.5">
            <Row gap={2.5}>
                <Switch
                    aria-label={`${device.name} on`}
                    checked={switchChecked}
                    disabled={switchDisabled}
                    onCheckedChange={(checked) => bypassDevice(device.id, !checked)}
                />
                <span className="text-xs leading-4 text-text-secondary">
                    {resolveBypassLabel({ safeStartDisabled: slot.safeStartDisabled, bypassed: device.bypassed })}
                </span>
                <span className="flex-1" />
                {slot.editor ? <EditorKey deviceName={device.name} editor={slot.editor} /> : null}
            </Row>
            {slot.editorFailure !== undefined && (
                <span role="alert" className="block break-words text-xs leading-4 text-destructive">
                    {slot.editorFailure}
                </span>
            )}
        </Stack>
    );
};

type PluginNotesProps = {
    device: Device;
    hostState: DeviceHostState;
    slot: DeviceSlot;
};

/** A loaded plugin's warning, and that it has no editor window where that is so. */
const PluginNotes = ({ device, hostState, slot }: PluginNotesProps): ReactElement | null => {
    const parameterState = useStore(externalPluginParameterStore, defaultExternalPluginParameterState);
    const instanceId = device.externalInstanceId;
    const isLoaded = instanceId !== undefined && hostState.activations[instanceId]?.status === 'active';
    const warning = isLoaded ? slot.activationMessage : undefined;
    const access = resolveExternalPluginEditorAccess(device, hostState.supportedPlugins, hostState.activations);
    if (warning === undefined && access !== 'no-editor') {
        return null;
    }

    const snapshot = instanceId ? parameterState.byInstanceId[instanceId] : undefined;
    const listsParameters = snapshot !== undefined && snapshot.parameters.length > 0;

    return (
        <Stack gap={2}>
            {warning !== undefined && (
                <span className="block break-words text-xs leading-4 text-[var(--color-state-warning)]">{warning}</span>
            )}
            {access === 'no-editor' && (
                <span className="block text-xs leading-4 text-text-tertiary">
                    This plugin has no editor window of its own.
                    {listsParameters && ' Its parameters are listed below.'}
                </span>
            )}
        </Stack>
    );
};

type ExternalPluginDeviceViewProps = {
    device: Device;
    trackId: string;
    track: Track | undefined;
    onBack: () => void;
};

/** A third-party plugin's view: bypass and its editor in the head, then its own parameters. */
export const ExternalPluginDeviceView = ({
    device,
    trackId,
    track,
    onBack,
}: ExternalPluginDeviceViewProps): ReactElement => {
    const scanState = useStore(pluginScanStore, defaultPluginScanState);
    const hostState = useDeviceHostState();
    const slot = deriveDeviceSlot(device, hostState);
    // A third-party plugin's title says its format, once the scan knows the plugin.
    const format = findScannedPluginForDevice(device, scanState.scannedPlugins)?.format.toUpperCase();

    return (
        // Focusable, so that a click on a name, a value or blank space leaves focus, and Delete, in here.
        <div
            role="group"
            aria-label={`${device.name} plugin`}
            tabIndex={-1}
            className="outline-hidden"
            onKeyDown={keepRemoveKeysFromApp}
            onPointerDownCapture={keepFocusInView}
        >
            <InspectorBody className="@container">
                <DeviceViewHeader deviceName={device.name} track={track} kind={format} onBack={onBack}>
                    <BypassAndEditorRow device={device} slot={slot} />
                </DeviceViewHeader>
                <PluginNotes device={device} hostState={hostState} slot={slot} />
                {/* Keyed by instance so pending values, refusals, filter and page reset on a device switch. */}
                <ExternalPluginParameterList
                    key={device.externalInstanceId ?? device.id}
                    trackId={trackId}
                    device={device}
                />
            </InspectorBody>
        </div>
    );
};
