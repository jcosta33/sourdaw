import { type ChangeEvent, Fragment, type ReactElement, useId } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawSegmentGroup } from '#/components/daw/DawSegmentGroup';
import { Slider } from '#/components/ui/slider';
import { Switch } from '#/components/ui/switch';

import {
    AUTO_BACKUP_INTERVAL_OPTIONS,
    AUTO_BACKUP_MAX_COUNT_OPTIONS,
    AUTO_SAVE_INTERVAL_OPTIONS,
    GRID_SNAP_OPTIONS,
    defaultPreferences,
    isAutoBackupIntervalMs,
    isAutoBackupMaxCount,
    isAutoSaveIntervalMs,
    type Preferences,
    type SoloModePreference,
} from '../../../models/Preferences';
import { PreferencesPage } from '../PreferencesPage';
import { SettingGroup, SettingRow, ToggleRow, VoiceKeyEditor } from '../preferencesShared';

type SectionProps = {
    prefs: Preferences;
    update: (partial: Partial<Preferences>) => void;
};

type BarChoice = '0' | '1' | '2' | '4';

const BARS: Record<BarChoice, Preferences['recordCountIn']> = { '0': 0, '1': 1, '2': 2, '4': 4 };
const BAR_CHOICES: Record<Preferences['recordCountIn'], BarChoice> = { 0: '0', 1: '1', 2: '2', 4: '4' };
const BARS_UNIT = 'Length in bars';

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

// The switch beside the list turns snapping off, so the list leaves that value out.
const GRID_SNAP_GROUPS = (['straight', 'triplet', 'dotted'] as const).map((family) => ({
    family,
    options: GRID_SNAP_OPTIONS.filter((option) => option.family === family),
}));

const SOLO_MODE_OPTIONS: { value: SoloModePreference; label: string }[] = [
    { value: 'sip', label: 'SIP' },
    { value: 'pfl', label: 'PFL' },
];

const SOLO_MODE_FACTS: Record<SoloModePreference, string> = {
    sip: 'Solo In Place: mute all others. This is the standard.',
    pfl: 'Pre-Fader Listen: monitor at unity gain.',
};

const AUTO_SAVE_FACT =
    'Saves the project over your last save, at the chosen interval while playback is stopped. Crash recovery runs even when this is off.';
const AUTO_SAVE_DESCRIPTION_ID = 'auto-save-policy-description';
const AUTO_BACKUP_FACT =
    'Keeps dated copies of your project when it changes, without interrupting playback or recording.';
const AUTO_BACKUP_DESCRIPTION_ID = 'auto-backup-policy-description';

const SnapToGridRow = ({ prefs, update }: SectionProps): ReactElement => {
    const isSnapping = prefs.snapToGrid && prefs.gridSubdivision !== 'off';

    const handleSnapChange = (snapToGrid: boolean): void => {
        if (snapToGrid && prefs.gridSubdivision === 'off') {
            update({ snapToGrid, gridSubdivision: defaultPreferences.gridSubdivision });
            return;
        }
        update({ snapToGrid });
    };

    const handleGridChange = (event: ChangeEvent<HTMLSelectElement>): void => {
        const chosen = GRID_SNAP_OPTIONS.find((option) => option.value === event.target.value);
        if (chosen) {
            update({ gridSubdivision: chosen.value });
        }
    };

    return (
        <SettingRow label="Snap to Grid">
            <Switch checked={isSnapping} onCheckedChange={handleSnapChange} aria-label="Snap to Grid" />
            {isSnapping ? (
                <DawCompactSelect
                    value={prefs.gridSubdivision}
                    onChange={handleGridChange}
                    size="slot"
                    className="min-w-0 flex-1"
                    aria-label="Grid Snap"
                >
                    {GRID_SNAP_GROUPS.map(({ family, options }, index) => (
                        <Fragment key={family}>
                            {index > 0 ? <hr /> : null}
                            {options.map((option) => (
                                <option key={option.value} value={option.value}>
                                    {option.label}
                                </option>
                            ))}
                        </Fragment>
                    ))}
                </DawCompactSelect>
            ) : null}
        </SettingRow>
    );
};

const AutoBackupRow = ({ prefs, update }: SectionProps): ReactElement => {
    const handleIntervalChange = (event: ChangeEvent<HTMLSelectElement>): void => {
        const interval = Number(event.target.value);
        if (!isAutoBackupIntervalMs(interval)) {
            return;
        }
        update({ autoBackupIntervalMs: interval });
    };

    const handleMaxCountChange = (event: ChangeEvent<HTMLSelectElement>): void => {
        const maxCount = Number(event.target.value);
        if (!isAutoBackupMaxCount(maxCount)) {
            return;
        }
        update({ autoBackupMaxCount: maxCount });
    };

    return (
        <SettingRow label="Automatic Backups" info={{ id: AUTO_BACKUP_DESCRIPTION_ID, text: AUTO_BACKUP_FACT }}>
            <Switch
                checked={prefs.autoBackupEnabled}
                onCheckedChange={(autoBackupEnabled) => update({ autoBackupEnabled })}
                aria-label="Automatic Backups"
                aria-describedby={AUTO_BACKUP_DESCRIPTION_ID}
            />
            {prefs.autoBackupEnabled ? (
                <>
                    <DawCompactSelect
                        value={prefs.autoBackupIntervalMs}
                        onChange={handleIntervalChange}
                        size="slot"
                        className="min-w-0 flex-1"
                        aria-label="Backup interval"
                        aria-describedby={AUTO_BACKUP_DESCRIPTION_ID}
                    >
                        {AUTO_BACKUP_INTERVAL_OPTIONS.map((option) => (
                            <option key={option.value} value={option.value}>
                                {option.label}
                            </option>
                        ))}
                    </DawCompactSelect>
                    <DawCompactSelect
                        value={prefs.autoBackupMaxCount}
                        onChange={handleMaxCountChange}
                        size="slot"
                        className="min-w-0 flex-1"
                        aria-label="Backups to keep"
                        aria-describedby={AUTO_BACKUP_DESCRIPTION_ID}
                    >
                        {AUTO_BACKUP_MAX_COUNT_OPTIONS.map((option) => (
                            <option key={option.value} value={option.value}>
                                {option.label}
                            </option>
                        ))}
                    </DawCompactSelect>
                </>
            ) : null}
        </SettingRow>
    );
};

const TimelineRows = ({ prefs, update }: SectionProps): ReactElement => (
    <SettingGroup>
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
        <SnapToGridRow prefs={prefs} update={update} />
        <ToggleRow
            label="Snap to Zero Crossing"
            value={prefs.snapToZeroCrossing}
            onChange={(snapToZeroCrossing) => update({ snapToZeroCrossing })}
        />
        <ToggleRow label="Show Minimap" value={prefs.showMinimap} onChange={(showMinimap) => update({ showMinimap })} />
    </SettingGroup>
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
        <SettingRow label="Auto Save" info={{ id: AUTO_SAVE_DESCRIPTION_ID, text: AUTO_SAVE_FACT }}>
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

const AutoBackupRow = ({ prefs, update }: SectionProps): ReactElement => {
    const handleIntervalChange = (event: ChangeEvent<HTMLSelectElement>): void => {
        const interval = Number(event.target.value);
        if (!isAutoBackupIntervalMs(interval)) {
            return;
        }
        update({ autoBackupIntervalMs: interval });
    };

    const handleMaxCountChange = (event: ChangeEvent<HTMLSelectElement>): void => {
        const maxCount = Number(event.target.value);
        if (!isAutoBackupMaxCount(maxCount)) {
            return;
        }
        update({ autoBackupMaxCount: maxCount });
    };

    return (
        <SettingRow label="Automatic Backups" info={{ id: AUTO_BACKUP_DESCRIPTION_ID, text: AUTO_BACKUP_FACT }}>
            <Switch
                checked={prefs.autoBackupEnabled}
                onCheckedChange={(autoBackupEnabled) => update({ autoBackupEnabled })}
                aria-label="Automatic Backups"
                aria-describedby={AUTO_BACKUP_DESCRIPTION_ID}
            />
            {prefs.autoBackupEnabled ? (
                <>
                    <DawCompactSelect
                        value={prefs.autoBackupIntervalMs}
                        onChange={handleIntervalChange}
                        size="slot"
                        className="min-w-0 flex-1"
                        aria-label="Backup interval"
                        aria-describedby={AUTO_BACKUP_DESCRIPTION_ID}
                    >
                        {AUTO_BACKUP_INTERVAL_OPTIONS.map((option) => (
                            <option key={option.value} value={option.value}>
                                {option.label}
                            </option>
                        ))}
                    </DawCompactSelect>
                    <DawCompactSelect
                        value={prefs.autoBackupMaxCount}
                        onChange={handleMaxCountChange}
                        size="slot"
                        className="min-w-0 flex-1"
                        aria-label="Backups to keep"
                        aria-describedby={AUTO_BACKUP_DESCRIPTION_ID}
                    >
                        {AUTO_BACKUP_MAX_COUNT_OPTIONS.map((option) => (
                            <option key={option.value} value={option.value}>
                                {option.label}
                            </option>
                        ))}
                    </DawCompactSelect>
                </>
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

const RecordingRows = ({ prefs, update }: SectionProps): ReactElement => {
    const countInUnitId = useId();

    return (
        <SettingGroup>
            <MetronomeRow prefs={prefs} update={update} />
            <SettingRow label="Count-In">
                <div className="min-w-0 flex-1" title={BARS_UNIT}>
                    <DawSegmentGroup
                        label="Count-In"
                        aria-describedby={countInUnitId}
                        options={COUNT_IN_OPTIONS}
                        value={BAR_CHOICES[prefs.recordCountIn]}
                        onChange={(choice) => update({ recordCountIn: BARS[choice] })}
                    />
                    <span id={countInUnitId} className="sr-only">
                        {BARS_UNIT}
                    </span>
                </div>
            </SettingRow>
            <SettingRow label="Pre-roll">
                <Switch
                    checked={prefs.preRollEnabled}
                    onCheckedChange={(preRollEnabled) => update({ preRollEnabled })}
                    aria-label="Pre-roll"
                />
                {prefs.preRollEnabled ? (
                    <div className="min-w-0 flex-1" title={BARS_UNIT}>
                        <DawSegmentGroup
                            label="Pre-roll bars"
                            options={PRE_ROLL_OPTIONS}
                            value={PRE_ROLL_CHOICES[prefs.preRollBars]}
                            onChange={(choice) => update({ preRollBars: PRE_ROLL_BARS[choice] })}
                        />
                    </div>
                ) : null}
            </SettingRow>
        </SettingGroup>
    );
};

export const GeneralSection = ({ prefs, update }: SectionProps): ReactElement => {
    const soloModeDescriptionId = useId();

    return (
        <PreferencesPage title="General">
            <div>
                <TimelineRows prefs={prefs} update={update} />
                <SettingGroup>
                    <AutoSaveRow prefs={prefs} update={update} />
                    <AutoBackupRow prefs={prefs} update={update} />
                </SettingGroup>
                <RecordingRows prefs={prefs} update={update} />
                <SettingGroup>
                    <SettingRow
                        label="Solo Mode"
                        info={{ id: soloModeDescriptionId, text: SOLO_MODE_FACTS[prefs.soloMode] }}
                    >
                        <div className="min-w-0 flex-1">
                            <DawSegmentGroup
                                label="Solo Mode"
                                aria-describedby={soloModeDescriptionId}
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
                </SettingGroup>
            </div>
        </PreferencesPage>
    );
};
