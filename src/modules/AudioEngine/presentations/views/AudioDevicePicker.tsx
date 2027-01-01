import { type ReactElement, useState, useEffect, useId } from 'react';

import { RefreshCw } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawSettingGroup, DawSettingRow } from '#/components/daw/DawSettingRow';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';

import { audioDeviceStore } from '../../stores/audioDeviceStore';
import { getAudioDevices, type AudioDeviceInfo } from '../../useCases/audioDeviceSelection/getAudioDevices';
import { setInputDevice } from '../../useCases/audioDeviceSelection/setInputDevice';
import { setOutputDevice } from '../../useCases/audioDeviceSelection/setOutputDevice';

const defaultAudioDeviceState = {
    selectedOutputId: null,
    selectedInputId: null,
};

const OUTPUT_FACT =
    'While the native audio engine is playing, sound goes to the system default output and this cannot be changed.';

type DeviceSelectProps = {
    label: string;
    value: string;
    devices: AudioDeviceInfo[];
    loading: boolean;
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

const DeviceSelect = ({ label, value, devices, loading, onChange, describedBy }: DeviceSelectProps): ReactElement => (
    <DawCompactSelect
        value={value}
        onChange={(event) => onChange(event.target.value)}
        tone="inset"
        size="slot"
        className="min-w-0 flex-1"
        aria-label={label}
        aria-describedby={describedBy}
        disabled={loading}
    >
        <DeviceOptions value={value} devices={devices} loading={loading} />
    </DawCompactSelect>
);

export const AudioDevicePicker = (): ReactElement => {
    const state = useStore(audioDeviceStore, defaultAudioDeviceState);
    const outputFactId = useId();

    const [devices, setDevices] = useState<AudioDeviceInfo[]>([]);
    const [loading, setLoading] = useState(true);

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
            <DawSettingRow label="Output" info={{ id: outputFactId, text: OUTPUT_FACT }}>
                <DeviceSelect
                    label="Audio output device"
                    value={state?.selectedOutputId ?? ''}
                    devices={devices.filter((device) => device.kind === 'audiooutput')}
                    loading={loading}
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
