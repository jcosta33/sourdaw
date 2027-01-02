import { type ReactElement, useState, useEffect, useId } from 'react';

import { RefreshCw } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawSettingGroup, DawSettingRow } from '#/components/daw/DawSettingRow';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { isDesktopRuntime } from '#/utils/desktopRuntime';

import { audioDeviceStore } from '../../stores/audioDeviceStore';
import { getAudioDevices, type AudioDeviceInfo } from '../../useCases/audioDeviceSelection/getAudioDevices';
import { setInputDevice } from '../../useCases/audioDeviceSelection/setInputDevice';
import { setOutputDevice } from '../../useCases/audioDeviceSelection/setOutputDevice';
import { NativeAudioDeviceSettingsPanel } from '../components/NativeAudioDeviceSettingsPanel';
import { useNativeAudioDeviceSettings } from '../hooks/useNativeAudioDeviceSettings';

const defaultAudioDeviceState = {
    selectedOutputId: null,
    selectedInputId: null,
};

const WEB_OUTPUT_FACT =
    'On the web, output selection uses browser AudioContext.setSinkId where supported. Buffer size and sample rate are controlled by the browser.';

const UNSUPPORTED_WEB_OUTPUT_CAPTION =
    'This browser does not support output device selection (AudioContext.setSinkId). Audio plays through the system default output.';

function supportsWebOutputSinkSelection(): boolean {
    return typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype;
}

type DeviceSelectProps = {
    label: string;
    value: string;
    devices: AudioDeviceInfo[];
    loading: boolean;
    disabled?: boolean;
    onChange: (deviceId: string) => void;
    describedBy?: string;
};

/** The field's choices, or the one line that stands in for them while the devices are being read. */
const DeviceOptions = ({ value, devices, loading }: Pick<DeviceSelectProps, 'value' | 'devices' | 'loading'>) => {
    if (loading) {
        return <option value={value}>Detecting devices...</option>;
    }
    return (
        <>
            <option value="">Default</option>
            {devices.map((device) => (
                <option key={device.id} value={device.id}>
                    {device.label}
                </option>
            ))}
        </>
    );
};

const DeviceSelect = ({
    label,
    value,
    devices,
    loading,
    disabled = false,
    onChange,
    describedBy,
}: DeviceSelectProps): ReactElement => (
    <DawCompactSelect
        value={value}
        onChange={(event) => onChange(event.target.value)}
        tone="inset"
        size="slot"
        className="min-w-0 flex-1"
        aria-label={label}
        aria-describedby={describedBy}
        disabled={loading || disabled}
    >
        <DeviceOptions value={value} devices={devices} loading={loading} />
    </DawCompactSelect>
);

const NativeAudioDevicePicker = (): ReactElement => {
    const { state, refresh, selectOutputDevice, selectInputDevice, selectBufferFrames, selectSampleRate } =
        useNativeAudioDeviceSettings();

    return (
        <NativeAudioDeviceSettingsPanel
            state={state}
            onRefresh={refresh}
            onSelectOutputDevice={selectOutputDevice}
            onSelectInputDevice={selectInputDevice}
            onSelectBufferFrames={selectBufferFrames}
            onSelectSampleRate={selectSampleRate}
        />
    );
};

const WebAudioDevicePicker = (): ReactElement => {
    const state = useStore(audioDeviceStore, defaultAudioDeviceState);
    const outputFactId = useId();

    const [devices, setDevices] = useState<AudioDeviceInfo[]>([]);
    const [loading, setLoading] = useState(true);
    const outputSinkSupported = supportsWebOutputSinkSelection();

    const refresh = () => {
        setLoading(true);
        void getAudioDevices().then((result) => {
            setDevices(result);
            setLoading(false);
            return null;
        });
    };

    useEffect(() => {
        refresh();
    }, []);

    return (
        <DawSettingGroup>
            <DawSettingRow
                label="Output"
                info={{ id: outputFactId, text: WEB_OUTPUT_FACT }}
                caption={outputSinkSupported ? null : UNSUPPORTED_WEB_OUTPUT_CAPTION}
            >
                <DeviceSelect
                    label="Audio output device"
                    value={state?.selectedOutputId ?? ''}
                    devices={devices.filter((device) => device.kind === 'audiooutput')}
                    loading={loading}
                    disabled={!outputSinkSupported}
                    onChange={(deviceId) => {
                        void setOutputDevice(deviceId);
                    }}
                    describedBy={outputFactId}
                />
                <Button
                    variant="default"
                    size="icon-sm"
                    onClick={refresh}
                    aria-label="Refresh audio devices"
                    title="Re-enumerate audio devices"
                >
                    <RefreshCw className="size-3.5" />
                </Button>
            </DawSettingRow>
            <DawSettingRow label="Input">
                <DeviceSelect
                    label="Audio input device"
                    value={state?.selectedInputId ?? ''}
                    devices={devices.filter((device) => device.kind === 'audioinput')}
                    loading={loading}
                    onChange={setInputDevice}
                />
            </DawSettingRow>
        </DawSettingGroup>
    );
};

export const AudioDevicePicker = (): ReactElement => {
    if (isDesktopRuntime()) {
        return <NativeAudioDevicePicker />;
    }
    return <WebAudioDevicePicker />;
};
