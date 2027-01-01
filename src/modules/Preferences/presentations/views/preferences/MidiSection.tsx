import { type ChangeEvent, type ReactElement, useId } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { Slider } from '#/components/ui/slider';
import { MidiDevicePicker } from '#/modules/AudioEngine/presentations/views';
import { HardwareMappingManager } from '#/modules/ControlSurface/presentations/views';

import { PreferencesPage } from '../PreferencesPage';
import { SettingGroup, SettingRow } from '../preferencesShared';

import type { Preferences } from '../../../models/Preferences';

type SectionProps = {
    prefs: Preferences;
    update: (partial: Partial<Preferences>) => void;
};

const INPUT_CHANNEL_FACT = 'Notes on other channels are ignored.';
const DEFAULT_VELOCITY_FACT = 'For notes drawn without a keyboard.';
const MIDI_CHANNELS = Array.from({ length: 16 }, (_, index) => index + 1);

function formatChannelValue(channel: Preferences['midiInputChannel']): string {
    if (channel === 'all') {
        return 'all';
    }
    return String(channel);
}

function parseChannelValue(value: string): Preferences['midiInputChannel'] {
    if (value === 'all') {
        return 'all';
    }
    return Number(value);
}

const InputChannelRow = ({ prefs, update }: SectionProps): ReactElement => {
    const channelFactId = useId();

    const handleChannelChange = (event: ChangeEvent<HTMLSelectElement>): void => {
        update({ midiInputChannel: parseChannelValue(event.target.value) });
    };

    return (
        <SettingRow label="Input Channel" info={{ id: channelFactId, text: INPUT_CHANNEL_FACT }}>
            <DawCompactSelect
                value={formatChannelValue(prefs.midiInputChannel)}
                onChange={handleChannelChange}
                tone="inset"
                size="slot"
                className="min-w-0 flex-1"
                aria-label="MIDI input channel"
                aria-describedby={channelFactId}
            >
                <option value="all">All Channels</option>
                {MIDI_CHANNELS.map((channel) => (
                    <option key={channel} value={channel}>
                        Channel {channel}
                    </option>
                ))}
            </DawCompactSelect>
        </SettingRow>
    );
};

const DefaultVelocityRow = ({ prefs, update }: SectionProps): ReactElement => {
    const velocityFactId = useId();

    return (
        <SettingRow label="Default Velocity" info={{ id: velocityFactId, text: DEFAULT_VELOCITY_FACT }}>
            <Slider
                value={[prefs.defaultVelocity]}
                onValueChange={([value]) => {
                    if (value !== undefined) {
                        update({ defaultVelocity: value });
                    }
                }}
                min={1}
                max={127}
                step={1}
                className="h-[26px] min-w-0 flex-1"
                aria-label="Default MIDI velocity"
                aria-describedby={velocityFactId}
            />
            <span className="w-[34px] shrink-0 text-right text-xs text-text-primary tabular-nums">
                {prefs.defaultVelocity}
            </span>
        </SettingRow>
    );
};

export const MidiSection = ({ prefs, update }: SectionProps): ReactElement => (
    <PreferencesPage title="MIDI">
        <div>
            <SettingGroup>
                <MidiDevicePicker />
                <InputChannelRow prefs={prefs} update={update} />
                <DefaultVelocityRow prefs={prefs} update={update} />
            </SettingGroup>
            <HardwareMappingManager />
        </div>
    </PreferencesPage>
);
