import { type ReactElement } from 'react';

import { MechanicalSwitch } from '#/components/daw/MechanicalSwitch';
import { Stack } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { bypassDevice, getBuiltinPlugins, isExternalPluginDeviceType } from '#/modules/Arrangement/useCases';
import {
    defaultExternalPluginActivationState,
    defaultPluginScanState,
    externalPluginActivationStore,
    pluginScanStore,
} from '#/modules/PluginHost/stores';
import { findScannedPluginForDevice, isSupportedPluginFormat } from '#/modules/PluginHost/useCases';

import { type DeviceParameterView as DeviceParameter } from '../../../models/PluginDescriptorViewTypes';
import { type Device } from '../../../models/TrackViewTypes';
import { InspectorBody } from '../../components/Inspector/InspectorBody';
import { InspectorDetailHeader } from '../../components/Inspector/InspectorDetailHeader';
import { MetaText } from '../../components/Inspector/MetaText';
import { useTracks } from '../../hooks/useTracks';

import { resolveDeviceLayout } from './deviceLayoutRegistry';
import { ExternalPluginParameterList } from './ExternalPluginParameterList';
import { GenericDeviceLayout } from './GenericDeviceLayout';
import { resolveDevicePlugin } from './resolveDevicePlugin';
import {
    type ExternalPluginEditorAccess,
    resolveExternalPluginEditorAccess,
} from './resolveExternalPluginEditorAccess';

import './layouts/BuiltinSynthLayout';
import './layouts/BuiltinLufsMeterLayout';
import './layouts/FaustInstrumentLayout';
import './layouts/HammondB3Layout';
import './layouts/LufsMeterLayout';
import './layouts/effects';

type DeviceInspectorProps = {
    device: Device;
    trackId: string;
    onBack: () => void;
};

/**
 * Derive parameters from a device's parameterValues when no static descriptor exists.
 * This handles Faust instruments whose params vary per module.
 */
function deriveParamsFromValues(device: Device): DeviceParameter[] {
    const pv = device.parameterValues;
    if (!pv || Object.keys(pv).length === 0) {
        return [];
    }

    return Object.entries(pv).map(([id, value]) => {
        const numVal = typeof value === 'number' ? value : 0;
        // Heuristic ranges based on parameter name patterns
        let min = 0;
        let max: number;
        let unit = '';
        if (/gain|volume|level|mix|output|master/i.test(id)) {
            max = 1;
        } else if (/freq|cutoff|frequency/i.test(id)) {
            min = 20;
            max = 20000;
            unit = 'Hz';
        } else if (/attack|decay|release/i.test(id)) {
            min = 0.001;
            max = 5;
            unit = 's';
        } else if (/rate|speed/i.test(id)) {
            min = 0;
            max = 20;
            unit = 'Hz';
        } else if (/depth|amount/i.test(id)) {
            max = 100;
        } else if (/drawbar/i.test(id)) {
            max = 8;
        } else if (/resonance|q\b/i.test(id)) {
            min = 0.1;
            max = 20;
        } else {
            min = 0;
            max = Math.max(1, Math.abs(numVal) * 2 || 1);
        }

        return {
            id,
            deviceId: device.id,
            name: id.replaceAll('_', ' ').replaceAll(/\b\w/g, (context) => context.toUpperCase()),
            type: 'float' as const,
            value: numVal,
            defaultValue: numVal,
            minValue: min,
            maxValue: max,
            unit,
            automatable: true,
            hasAutomation: false,
        };
    });
}

/**
 * Where a third-party plugin's parameters are edited, per the state of its editor. The plugin's own
 * parameters are listed beneath the hint, so no builtin's controls can stand in for them.
 */
const EXTERNAL_PLUGIN_EDITOR_HINTS: Record<ExternalPluginEditorAccess, string> = {
    openable:
        "Parameters are listed below and can also be edited in the plugin's own window: use Open editor on its device in the track's device list.",
    'no-editor': 'This plugin has no editor window of its own; its parameters are listed below.',
    'not-loaded': "Its editor can be opened from its device in the track's device list once the plugin is loaded.",
};

/** A third-party plugin's title says its format, once the scan knows the plugin. */
function readPluginFormat(
    device: Device,
    scannedPlugins: Parameters<typeof findScannedPluginForDevice>[1]
): string | undefined {
    if (!isExternalPluginDeviceType(device.type)) {
        return undefined;
    }
    return findScannedPluginForDevice(device, scannedPlugins)?.format.toUpperCase();
}

export const DeviceInspector = ({ device, trackId, onBack }: DeviceInspectorProps): ReactElement => {
    const pluginScanState = useStore(pluginScanStore, defaultPluginScanState);
    const activationState = useStore(externalPluginActivationStore, defaultExternalPluginActivationState);
    const editorAccess = resolveExternalPluginEditorAccess(
        device,
        pluginScanState.scannedPlugins.filter((plugin) => isSupportedPluginFormat(plugin.format)),
        activationState.byInstanceId
    );
    const plugin = resolveDevicePlugin(getBuiltinPlugins(), device);
    const { tracks } = useTracks();
    const track = tracks.find((candidate) => candidate.id === trackId);
    const pluginFormat = readPluginFormat(device, pluginScanState.scannedPlugins);

    // Use static descriptor params, or derive from parameterValues for Faust/dynamic devices
    const parameters = plugin?.parameters ?? deriveParamsFromValues(device);

    const LayoutComponent = resolveDeviceLayout(device.type ?? '');
    const renderDeviceLayout = (): ReactElement => {
        if (isExternalPluginDeviceType(device.type)) {
            return (
                <Stack gap={2}>
                    <div>
                        <MetaText>{EXTERNAL_PLUGIN_EDITOR_HINTS[editorAccess]}</MetaText>
                    </div>
                    {/* Keyed by instance so pending values, refusals, filter and page reset on a device switch. */}
                    <ExternalPluginParameterList key={device.externalInstanceId ?? device.id} device={device} />
                </Stack>
            );
        }
        if (LayoutComponent) {
            return <LayoutComponent device={device} trackId={trackId} parameters={parameters} />;
        }
        if (parameters.length > 0) {
            return <GenericDeviceLayout device={device} trackId={trackId} parameters={parameters} />;
        }
        return (
            <div>
                <MetaText>No parameters available for this device.</MetaText>
            </div>
        );
    };

    return (
        <InspectorBody className="@container">
            <div
                data-device-view-header=""
                data-testid="device-inspector-header"
                className="sticky top-0 z-10 -mx-[11px] -mt-[13px] -mb-2 border-b border-border-soft bg-(--surface-plate-top) px-[11px] pt-[13px] pb-[7px]"
            >
                <InspectorDetailHeader
                    title={<span className="block truncate">{device.name}</span>}
                    onBack={onBack}
                    backLabel="Back to track"
                    parentName={track?.name}
                    // The master's strip stays neutral, whatever colour its track stores.
                    color={track?.kind === 'master' ? undefined : track?.color}
                    kind={pluginFormat}
                    actions={
                        // The 28px switch lies on the 20px title line, keeping its whole hit target.
                        <div className="-my-1 shrink-0">
                            <MechanicalSwitch
                                checked={!device.bypassed}
                                onChange={(context) => bypassDevice(device.id, !context)}
                                size="sm"
                            />
                        </div>
                    }
                />
            </div>
            {/* ── Registry-based layout ── */}
            {renderDeviceLayout()}
        </InspectorBody>
    );
};
