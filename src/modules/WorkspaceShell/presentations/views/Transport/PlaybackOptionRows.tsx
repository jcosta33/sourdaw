import { type ReactElement, useId } from 'react';

import { Check } from 'lucide-react';

import { DawMenuButton, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { Slider } from '#/components/ui/slider';
import { logger } from '#/infra/logger/appLogger';
import { useStore } from '#/infra/store/useStore';
import {
    defaultSoloModeState,
    defaultTimelineEditingState,
    soloModeStore,
    timelineEditingStore,
    timelineViewStore,
} from '#/modules/Arrangement/stores';
import { setSoloMode, toggleTimelineAutoScroll } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { PunchRecordingControls } from '#/modules/PunchRecording/presentations/views';
import { setMetronomeVolume, toggleOverdub } from '#/modules/Transport/useCases';
import { MENU_CONTROL_ROW_CLASS_NAME } from '#/utils/Styles/menuShape';

import { toggleRippleEditing } from '../../../useCases/rippleEditing';
import { toggleTimeDisplayMode } from '../../../useCases/togglePanel/panelToggles/toggleTimeDisplayMode';
import { useWorkspaceState } from '../../hooks/useWorkspaceState';

import { PlaybackSegmentedChoice } from './PlaybackSegmentedChoice';

/** A bar toggle that the narrow row has no room for, so the options carry it. */
type PlaybackToggle = {
    label: string;
    pressed: boolean;
    disabled?: boolean;
    onToggle: () => void;
};

type TickRowProps = {
    label: string;
    pressed: boolean;
    disabled?: boolean;
    /** Why the row does nothing now; it stays focusable so that the reason can be read. */
    unavailableReason?: string;
    onToggle: () => void;
};

const TickRow = ({ label, pressed, disabled, unavailableReason, onToggle }: TickRowProps): ReactElement => {
    const reasonId = useId();
    const unavailable = unavailableReason !== undefined;

    const toggle = (): void => {
        if (!unavailable) {
            onToggle();
        }
    };

    return (
        <DawMenuButton
            aria-label={label}
            aria-pressed={pressed}
            aria-disabled={unavailable ? true : undefined}
            aria-describedby={unavailable ? reasonId : undefined}
            disabled={disabled}
            onClick={toggle}
            leadingContent={pressed ? <Check className="size-3" aria-hidden="true" /> : null}
            trailingContent={unavailable ? <span id={reasonId}>{unavailableReason}</span> : null}
            className="aria-disabled:text-label-unavailable aria-disabled:hover:bg-transparent aria-disabled:hover:text-label-unavailable"
        >
            {label}
        </DawMenuButton>
    );
};

const RippleAndFollowRows = (): ReactElement => {
    const { rippleEditing } = useStore(timelineEditingStore, defaultTimelineEditingState);
    const { autoScrollEnabled } = useStore(timelineViewStore, {
        scrollX: 0,
        scrollY: 0,
        pixelsPerBeat: 12,
        autoScrollEnabled: true,
    });

    return (
        <>
            <TickRow label="Ripple" pressed={rippleEditing} onToggle={toggleRippleEditing} />
            <TickRow label="Follow Playhead" pressed={autoScrollEnabled} onToggle={toggleTimelineAutoScroll} />
        </>
    );
};

const ControlRow = ({ label, children }: { label: string; children: ReactElement | ReactElement[] }): ReactElement => (
    <div className={MENU_CONTROL_ROW_CLASS_NAME}>
        <span className="w-[78px] shrink-0 text-xs text-text-secondary">{label}</span>
        {children}
    </div>
);

const MetronomeVolumeRow = ({ volume }: { volume: number }): ReactElement => {
    const percent = Math.round(volume * 100);

    return (
        <ControlRow label="Metronome">
            <Slider
                min={0}
                max={100}
                step={1}
                value={[percent]}
                onValueChange={(values) => setMetronomeVolume((values[0] ?? 0) / 100)}
                className="flex-1"
                aria-label="Metronome volume"
                aria-valuetext={`${percent}%`}
            />
            <span className="w-[30px] shrink-0 text-right text-xs tabular-nums">{percent}%</span>
        </ControlRow>
    );
};

const setCountInLength = (bars: number): void => {
    void executeUserAppAction({ type: 'setCountInBars', payload: { bars } }).catch((error: unknown) => {
        logger.error(new Error('Count-in length change failed', { cause: error }));
    });
};

const COUNT_IN_CHOICES = [
    { value: 1, label: '1 bar' },
    { value: 2, label: '2' },
    { value: 4, label: '4' },
] as const;

/** The presets, plus a stored count they do not name, so that it still shows as chosen. */
const listCountInChoices = (stored: number): readonly { value: number; label: string }[] => {
    if (COUNT_IN_CHOICES.some((choice) => choice.value === stored)) {
        return COUNT_IN_CHOICES;
    }
    return [...COUNT_IN_CHOICES, { value: stored, label: String(stored) }].sort((a, b) => a.value - b.value);
};

const SoloModeRow = (): ReactElement => {
    const { soloMode } = useStore(soloModeStore, defaultSoloModeState);

    return (
        <ControlRow label="Solo mode">
            <PlaybackSegmentedChoice
                label="Solo mode"
                value={soloMode}
                onChoose={setSoloMode}
                choices={[
                    {
                        value: 'sip',
                        label: 'SIP',
                        title: 'Solo In Place — mutes non-soloed tracks',
                        testId: 'solo-mode-sip',
                    },
                    {
                        value: 'pfl',
                        label: 'PFL',
                        title: 'Pre Fader Listen — solo at unity gain',
                        testId: 'solo-mode-pfl',
                    },
                ]}
            />
        </ControlRow>
    );
};

const PositionRow = (): ReactElement => {
    const { timeDisplayMode } = useWorkspaceState();

    const choose = (mode: typeof timeDisplayMode): void => {
        if (mode !== timeDisplayMode) {
            toggleTimeDisplayMode();
        }
    };

    return (
        <ControlRow label="Position">
            <PlaybackSegmentedChoice
                label="Position display"
                value={timeDisplayMode}
                onChoose={choose}
                choices={[
                    { value: 'musical', label: 'Bars' },
                    { value: 'time', label: 'Time' },
                ]}
            />
        </ControlRow>
    );
};

export type PlaybackOptionRowsProps = {
    barToggles: readonly PlaybackToggle[];
    holdsRippleAndFollow: boolean;
    overdubEnabled: boolean;
    overdubAvailable: boolean;
    metronomeVolume: number;
    countInBars: number;
};

/** Every option above the clip browser's row, top to bottom. */
export const PlaybackOptionRows = ({
    barToggles,
    holdsRippleAndFollow,
    overdubEnabled,
    overdubAvailable,
    metronomeVolume,
    countInBars,
}: PlaybackOptionRowsProps): ReactElement => (
    <>
        {barToggles.map((toggle) => (
            <TickRow key={toggle.label} {...toggle} />
        ))}
        {holdsRippleAndFollow ? <RippleAndFollowRows /> : null}
        {barToggles.length > 0 || holdsRippleAndFollow ? <DawMenuSeparator /> : null}
        <TickRow
            label="Overdub"
            pressed={overdubEnabled}
            unavailableReason={overdubAvailable ? undefined : 'Arm a MIDI track first'}
            onToggle={toggleOverdub}
        />
        <PunchRecordingControls />
        <DawMenuSeparator />
        <MetronomeVolumeRow volume={metronomeVolume} />
        <ControlRow label="Count-in">
            <PlaybackSegmentedChoice
                label="Count-in bars"
                value={countInBars}
                onChoose={setCountInLength}
                choices={listCountInChoices(countInBars)}
            />
        </ControlRow>
        <SoloModeRow />
        <PositionRow />
    </>
);
