import { type ChangeEvent, type ReactElement, useId } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawSegmentGroup } from '#/components/daw/DawSegmentGroup';
import { Stack } from '#/components/layout';
import { Slider } from '#/components/ui/slider';
import { Switch } from '#/components/ui/switch';

import {
    AUTO_SAVE_INTERVAL_OPTIONS,
    isAutoSaveIntervalMs,
    type Preferences,
    type SoloModePreference,
} from '../../../models/Preferences';
import { PreferencesPage } from '../PreferencesPage';
import { SettingRow, ToggleRow, VoiceKeyEditor, GridSubdivisionSection } from '../preferencesShared';

type SectionProps = {
    prefs: Preferences;
    update: (partial: Partial<Preferences>) => void;
};

type BarChoice = '0' | '1' | '2' | '4';

const BARS: Record<BarChoice, Preferences['recordCountIn']> = { '0': 0, '1': 1, '2': 2, '4': 4 };
const BAR_CHOICES: Record<Preferences['recordCountIn'], BarChoice> = { 0: '0', 1: '1', 2: '2', 4: '4' };

const COUNT_IN_OPTIONS: { value: BarChoice; label: string }[] = [
    { value: '0', label: 'Off' },
    { value: '1', label: '1' },
    { value: '2', label: '2' },
    { value: '4', label: '4' },
];

const PRE_ROLL_BARS: Record<'1' | '2' | '4', Preferences['preRollBars']> = { '1': 1, '2': 2, '4': 4 };
const PRE_ROLL_CHOICES: Record<Preferences['preRollBars'], '1' | '2' | '4'> = { 1: '1', 2: '2', 4: '4' };

const PRE_ROLL_OPTIONS: { value: '1' | '2' | '4'; label: string }[] = [
    { value: '1', label: '1' },
    { value: '2', label: '2' },
    { value: '4', label: '4' },
];

const TRACK_HEIGHT_OPTIONS: { value: Preferences['trackHeight']; label: string }[] = [
    { value: 'compact', label: 'Compact' },
    { value: 'normal', label: 'Normal' },
    { value: 'large', label: 'Large' },
];

const SOLO_MODE_OPTIONS: { value: SoloModePreference; label: string }[] = [
    { value: 'sip', label: 'SIP' },
    { value: 'pfl', label: 'PFL' },
];

const SOLO_MODE_CAPTIONS: Record<SoloModePreference, string> = {
    sip: 'Solo In Place: mute all others. This is the standard.',
    pfl: 'Pre-Fader Listen: monitor at unity gain.',
};

const AUTO_SAVE_DESCRIPTION_ID = 'auto-save-policy-description';

const TimelineRows = ({ prefs, update }: SectionProps): ReactElement => (
    <Stack gap={2.5}>
        <SettingRow label="Track Height">
            <div className="min-w-0 flex-1">
                <DawSegmentGroup
                    label="Track Height"
                    options={TRACK_HEIGHT_OPTIONS}
                    value={prefs.trackHeight}
                    onChange={(trackHeight) => update({ trackHeight })}
                />
            </div>
        </SettingRow>
        <GridSubdivisionSection
            value={prefs.gridSubdivision}
            onChange={(gridSubdivision) => update({ gridSubdivision })}
        />
        <ToggleRow label="Snap to Grid" value={prefs.snapToGrid} onChange={(snapToGrid) => update({ snapToGrid })} />
        <ToggleRow
            label="Snap to Zero Crossing"
            value={prefs.snapToZeroCrossing}
            onChange={(snapToZeroCrossing) => update({ snapToZeroCrossing })}
        />
        <ToggleRow label="Show Minimap" value={prefs.showMinimap} onChange={(showMinimap) => update({ showMinimap })} />
    </Stack>
);

const AutoSaveRow = ({ prefs, update }: SectionProps): ReactElement => {
    const handleIntervalChange = (event: ChangeEvent<HTMLSelectElement>): void => {
        const interval = Number(event.target.value);
        if (!isAutoSaveIntervalMs(interval)) {
            return;
        }
        update({ autoSaveIntervalMs: interval });
    };

    return (
        <SettingRow
            label="Auto Save"
            caption={
                <p id={AUTO_SAVE_DESCRIPTION_ID}>
                    Auto Save creates a reopenable local project snapshot while playback is stopped. Turning it off
                    stops scheduled snapshots; crash-recovery data still updates in the background.
                </p>
            }
        >
            <Switch
                checked={prefs.autoSave}
                onCheckedChange={(autoSave) => update({ autoSave })}
                aria-label="Auto Save"
                aria-describedby={AUTO_SAVE_DESCRIPTION_ID}
            />
            {prefs.autoSave ? (
                <DawCompactSelect
                    value={prefs.autoSaveIntervalMs}
                    onChange={handleIntervalChange}
                    size="slot"
                    className="min-w-0 flex-1"
                    aria-label="Auto-save interval"
                    aria-describedby={AUTO_SAVE_DESCRIPTION_ID}
                >
                    {AUTO_SAVE_INTERVAL_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                            {option.label}
                        </option>
                    ))}
                </DawCompactSelect>
            ) : null}
        </SettingRow>
    );
};

const MetronomeRow = ({ prefs, update }: SectionProps): ReactElement => (
    <SettingRow label="Metronome">
        <Switch
            checked={prefs.metronomeEnabled}
            onCheckedChange={(metronomeEnabled) => update({ metronomeEnabled })}
            aria-label="Metronome"
        />
        {prefs.metronomeEnabled ? (
            <>
                <Slider
                    value={[prefs.metronomeVolume * 100]}
                    onValueChange={([value]) => {
                        if (value !== undefined) {
                            update({ metronomeVolume: value / 100 });
                        }
                    }}
                    max={100}
                    step={1}
                    className="min-w-0 flex-1"
                    aria-label="Metronome volume"
                />
                <span className="w-10 shrink-0 text-right text-xs text-text-primary tabular-nums">
                    {Math.round(prefs.metronomeVolume * 100)}%
                </span>
            </>
        ) : null}
    </SettingRow>
);

const RecordingRows = ({ prefs, update }: SectionProps): ReactElement => (
    <Stack gap={2.5}>
        <MetronomeRow prefs={prefs} update={update} />
        <SettingRow label="Count-In (bars)">
            <div className="min-w-0 flex-1">
                <DawSegmentGroup
                    label="Count-In (bars)"
                    options={COUNT_IN_OPTIONS}
                    value={BAR_CHOICES[prefs.recordCountIn]}
                    onChange={(choice) => update({ recordCountIn: BARS[choice] })}
                />
            </div>
        </SettingRow>
        <SettingRow label="Pre-roll (bars)">
            <Switch
                checked={prefs.preRollEnabled}
                onCheckedChange={(preRollEnabled) => update({ preRollEnabled })}
                aria-label="Pre-roll"
            />
            {prefs.preRollEnabled ? (
                <div className="min-w-0 flex-1">
                    <DawSegmentGroup
                        label="Pre-roll bars"
                        options={PRE_ROLL_OPTIONS}
                        value={PRE_ROLL_CHOICES[prefs.preRollBars]}
                        onChange={(choice) => update({ preRollBars: PRE_ROLL_BARS[choice] })}
                    />
                </div>
            ) : null}
        </SettingRow>
    </Stack>
);

export const GeneralSection = ({ prefs, update }: SectionProps): ReactElement => {
    const soloModeLabelId = useId();

    return (
        <PreferencesPage title="General">
            <Stack className="gap-[26px]">
                <TimelineRows prefs={prefs} update={update} />
                <AutoSaveRow prefs={prefs} update={update} />
                <RecordingRows prefs={prefs} update={update} />
                <Stack gap={2.5}>
                    <SettingRow
                        label="Solo Mode"
                        labelId={soloModeLabelId}
                        caption={SOLO_MODE_CAPTIONS[prefs.soloMode]}
                    >
                        <div className="min-w-0 flex-1">
                            <DawSegmentGroup
                                label="Solo Mode"
                                options={SOLO_MODE_OPTIONS}
                                value={prefs.soloMode}
                                onChange={(soloMode) => update({ soloMode })}
                            />
                        </div>
                    </SettingRow>
                    <VoiceKeyEditor
                        currentKey={prefs.voiceCommandKey}
                        onChange={(voiceCommandKey) => update({ voiceCommandKey })}
                    />
                </Stack>
            </Stack>
        </PreferencesPage>
    );
};
