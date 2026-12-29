import { type ReactElement } from 'react';

import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { cn } from '#/utils/Styles/cn';

import { type DeviceParameterView as DeviceParameter } from '../../../models/PluginDescriptorViewTypes';
import { type Device } from '../../../models/TrackViewTypes';
import { useDeviceParameterGesture } from '../../hooks/useDeviceParameterGesture';

import { DeviceParameterHeader } from './deviceParameter/DeviceParameterHeader';
import { DeviceParameterValueControl } from './deviceParameter/DeviceParameterValueControl';
import {
    type DeviceAutomationState,
    commitDeviceParameterValue,
    formatDeviceParameterDisplay,
    isDiscreteParameter,
    resolveDeviceParameterLane,
} from './deviceParameter/deviceParameterValueModel';
import { useDeviceParameterDropTarget } from './deviceParameter/useDeviceParameterDropTarget';
import { useDeviceParameterModulation } from './deviceParameter/useDeviceParameterModulation';

type DeviceParameterControlProps = {
    param: DeviceParameter;
    device: Device;
    trackId: string;
};

export const DeviceParameterControl = ({ param, device, trackId }: DeviceParameterControlProps): ReactElement => {
    const autoState = useStore<DeviceAutomationState>(automationStore, { lanes: [] });
    const trackState = useStore(trackStore, { tracks: [], selectedTrackId: null });

    const modulation = useDeviceParameterModulation({ trackId, deviceId: device.id, paramId: param.id });
    const dropTarget = useDeviceParameterDropTarget({ param, device, trackId, ...modulation });
    const laneInfo = resolveDeviceParameterLane({
        lanes: autoState.lanes,
        tracks: trackState.tracks,
        trackId,
        device,
        param,
    });

    const {
        value,
        gestureOwner,
        startGesture,
        isGestureCurrent,
        change: handleKnobChange,
    } = useDeviceParameterGesture({ param, device, trackId });
    const display = formatDeviceParameterDisplay(value, param);

    const commitParameterValue = (selectedValue: number): void => {
        commitDeviceParameterValue({ device, param, trackId, ...laneInfo, selectedValue });
    };
    const isDiscrete = isDiscreteParameter(param);
    const isStacked = param.unit === 'dB' || (isDiscrete && param.type !== 'bool');

    return (
        <div className={cn('flex w-full min-w-0', isStacked ? 'flex-col gap-2' : 'flex-row items-center gap-3')}>
            <DeviceParameterHeader
                param={param}
                device={device}
                trackId={trackId}
                display={display}
                isDiscrete={isDiscrete}
                isStacked={isStacked}
                targetId={laneInfo.targetId}
                activeLane={laneInfo.activeLane}
            />
            <div className={cn('flex items-center justify-center', isStacked ? 'w-full min-w-0 px-1' : 'shrink-0')}>
                <DeviceParameterValueControl
                    param={param}
                    device={device}
                    trackId={trackId}
                    value={value}
                    gestureOwner={gestureOwner}
                    startGesture={startGesture}
                    isGestureCurrent={isGestureCurrent}
                    handleKnobChange={handleKnobChange}
                    commitParameterValue={commitParameterValue}
                    dropTarget={dropTarget}
                />
            </div>
        </div>
    );
};
