/** The track menu's second views that choose what a track listens to. */

import { type ReactElement } from 'react';

import { DawMenuButton, DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { formatAudioInputSelection, parseAudioInputSelection } from '#/modules/AudioEngine/useCases';

import { type InputMonitoring, type Track } from '../../../models/Track';
import { setInputMonitoring } from '../../../useCases/setTrackGainPan/setInputMonitoring';
import { setTrackInput } from '../../../useCases/setTrackInput';
import { useAudioInputDevices } from '../../hooks/useAudioInputDevices';

import { getTickProps } from './trackSwitchItems';

const INPUT_MON_OPTIONS: { value: InputMonitoring; label: string }[] = [
    { value: 'auto', label: 'Auto' },
    { value: 'on', label: 'On' },
    { value: 'off', label: 'Off' },
];

const CHANNEL_MODE_OPTIONS: { value: 'stereo' | 'mono-1' | 'mono-2'; label: string }[] = [
    { value: 'stereo', label: 'Stereo (1/2)' },
    { value: 'mono-1', label: 'Mono (Ch 1)' },
    { value: 'mono-2', label: 'Mono (Ch 2)' },
];

type InputChoicesProps = {
    track: Track;
    onClose: () => void;
};

export const InputMonitoringChoices = ({ track, onClose }: InputChoicesProps): ReactElement => (
    <div>
        <DawMenuMutedRow>Input Monitoring</DawMenuMutedRow>
        {INPUT_MON_OPTIONS.map((option) => (
            <DawMenuButton
                key={option.value}
                {...getTickProps('menuitemradio', track.inputMonitoring === option.value)}
                onClick={() => {
                    setInputMonitoring(track.id, option.value);
                    onClose();
                }}
            >
                {option.label}
            </DawMenuButton>
        ))}
    </div>
);

export const AudioInputChoices = ({ track, onClose }: InputChoicesProps): ReactElement => {
    const inputDevices = useAudioInputDevices(true);
    const { deviceId, channelMode } = parseAudioInputSelection(track.inputId);

    // Only a loaded list can say the stored device is not on this machine.
    const inputChoices: { id: string | null; label: string }[] = [{ id: null, label: 'Default' }];
    if (inputDevices !== null) {
        inputChoices.push(...inputDevices);
    }
    if (inputDevices !== null && !inputChoices.some((choice) => choice.id === deviceId)) {
        inputChoices.push({ id: deviceId, label: 'Unavailable device' });
    }

    return (
        <div>
            <DawMenuMutedRow>Audio Input</DawMenuMutedRow>
            {inputChoices.map((device) => (
                <DawMenuButton
                    key={device.id ?? ''}
                    {...getTickProps('menuitemradio', deviceId === device.id)}
                    onClick={() => {
                        setTrackInput(track.id, formatAudioInputSelection(device.id, channelMode));
                        onClose();
                    }}
                >
                    {device.label}
                </DawMenuButton>
            ))}
            {inputDevices !== null && inputDevices.length === 0 ? (
                <DawMenuMutedRow>No audio inputs found</DawMenuMutedRow>
            ) : null}
            <DawMenuSeparator />
            <DawMenuMutedRow>Input Channels</DawMenuMutedRow>
            {CHANNEL_MODE_OPTIONS.map((option) => (
                <DawMenuButton
                    key={option.value}
                    {...getTickProps('menuitemradio', channelMode === option.value)}
                    onClick={() => {
                        setTrackInput(track.id, formatAudioInputSelection(deviceId, option.value));
                        onClose();
                    }}
                >
                    {option.label}
                </DawMenuButton>
            ))}
        </div>
    );
};
