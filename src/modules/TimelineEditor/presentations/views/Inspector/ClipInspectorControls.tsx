import { type ReactElement, useEffect, useRef, useState } from 'react';

import { CLIP_COLOR_SWATCHES } from '#/components/daw/colorPresets';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawValueReadout } from '#/components/daw/DawValueReadout';
import { Button } from '#/components/ui/button';
import { Slider } from '#/components/ui/slider';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { formatMusicalLengthParts, measureMusicalLength } from '#/modules/Transport/useCases';
import { dbToGain, formatGainDb, gainToDb, SEND_MIN_DB } from '#/utils/audioLevelLaw';

import { type Clip, type FollowAction, type StretchMode } from '../../../models/TrackViewTypes';
import { type useMeterInput } from '../../hooks/useMeterInput';

import { claimRemoveKey } from './claimRemoveKey';

/**
 * The gain slider travels in decibels: the floor is the effectively-silent
 * -60 dB (and commits as a hard 0, the way a closed send does), the ceiling is
 * `clampClipGain`'s gain-2 cap so the whole legal range is reachable.
 */
const CLIP_GAIN_MIN_DB = SEND_MIN_DB;
const CLIP_GAIN_MAX_DB = gainToDb(2);

const FOLLOW_ACTION_VALUES: readonly FollowAction[] = [
    'stop',
    'play_next',
    'play_previous',
    'play_random',
    'play_first',
    'play_last',
];

const SELECTED_SWATCH_SHADOW =
    'inset 0 0 0 1.5px var(--color-text-primary), inset 0 0 0 4px var(--color-bg-panel)';

function parseFollowAction(value: string): FollowAction | null {
    for (const candidate of FOLLOW_ACTION_VALUES) {
        if (candidate === value) {
            return candidate;
        }
    }
    return null;
}

function parseStretchMode(value: string): StretchMode {
    if (value === 'repitch' || value === 'timestretch') {
        return value;
    }
    return 'off';
}

function parseGainDbText(text: string): number | null {
    const trimmed = text.trim().toLowerCase().replaceAll('−', '-');
    if (trimmed === '-inf' || trimmed === '-infinity' || trimmed === '-∞') {
        return Number.NEGATIVE_INFINITY;
    }
    const parsed = Number.parseFloat(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
}

function formatGainReadout(db: number): { text: string; unit: string } {
    const gain = db <= CLIP_GAIN_MIN_DB ? 0 : dbToGain(db);
    return { text: formatGainDb(gain), unit: 'dB' };
}

function formatLengthDisplay(
    meter: ReturnType<typeof useMeterInput>,
    startBeat: number,
    lengthBeats: number
): { text: string; unit?: string } {
    const measured = measureMusicalLength({ ...meter, startBeat, lengthBeats });
    if ('quarterNotes' in measured) {
        return {
            text: String(measured.quarterNotes),
            unit: measured.quarterNotes === 1 ? 'quarter note' : 'quarter notes',
        };
    }
    if (measured.bars > 0 && measured.beats === 0 && measured.sixteenths === 0) {
        return {
            text: String(measured.bars),
            unit: measured.bars === 1 ? 'bar' : 'bars',
        };
    }
    return { text: formatMusicalLengthParts(measured) };
}

function useShiftFineStep(): boolean {
    const [fineGainStep, setFineGainStep] = useState(false);

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.key === 'Shift') {
                setFineGainStep(true);
            }
        };
        const onKeyUp = (event: KeyboardEvent): void => {
            if (event.key === 'Shift') {
                setFineGainStep(false);
            }
        };
        window.addEventListener('keydown', onKeyDown);
        window.addEventListener('keyup', onKeyUp);
        return () => {
            window.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('keyup', onKeyUp);
        };
    }, []);

    return fineGainStep;
}

export function ClipGainSection({
    clip,
    meter,
}: {
    clip: Clip;
    meter: ReturnType<typeof useMeterInput>;
}): ReactElement {
    const [gainDragDb, setGainDragDb] = useState<number | null>(null);
    const gainGestureStart = useRef<number | null>(null);
    const fineGainStep = useShiftFineStep();
    const clipGainDb = clip.gain <= 0 ? CLIP_GAIN_MIN_DB : gainToDb(clip.gain);
    const shownGainDb = gainDragDb ?? clipGainDb;
    const lengthDisplay = formatLengthDisplay(meter, clip.startBeat, clip.endBeat - clip.startBeat);

    const commitClipGain = (db: number): void => {
        const gestureStart = gainGestureStart.current ?? clip.gain;
        gainGestureStart.current = null;
        setGainDragDb(null);
        const gain = db <= CLIP_GAIN_MIN_DB ? 0 : dbToGain(db);
        if (gain === gestureStart) {
            return;
        }
        void executeUserAppAction({
            type: 'setClipGain',
            payload: { clipId: clip.id, gain, expectedGain: gestureStart },
        });
    };

    return (
        <div className="flex flex-col gap-2.5">
            <div className="flex items-end justify-between gap-2">
                <DawValueReadout
                    label="Gain"
                    ariaLabel="Clip gain value"
                    value={shownGainDb}
                    min={CLIP_GAIN_MIN_DB}
                    max={CLIP_GAIN_MAX_DB}
                    step={1}
                    fineStep={0.1}
                    format={formatGainReadout}
                    parse={parseGainDbText}
                    onChange={commitClipGain}
                    onPreview={(db) => setGainDragDb(db)}
                    onPreviewCancel={() => setGainDragDb(null)}
                    dragBasis={`${clip.id}:${clip.gain}`}
                    resetValue={0}
                />
                <div className="flex flex-col items-end gap-1">
                    <span className="text-caption leading-[15px] text-text-tertiary">Length</span>
                    <span className="flex items-baseline gap-0.5 whitespace-nowrap text-[19px] leading-6 [font-weight:var(--weight-large)] tabular-nums text-text-primary">
                        <span>{lengthDisplay.text}</span>
                        {lengthDisplay.unit ? (
                            <span className="text-caption leading-none text-text-tertiary">{lengthDisplay.unit}</span>
                        ) : null}
                    </span>
                </div>
            </div>
            <div role="presentation" onKeyDown={claimRemoveKey}>
                <Slider
                    value={[shownGainDb]}
                    defaultValue={[0]}
                    min={CLIP_GAIN_MIN_DB}
                    max={CLIP_GAIN_MAX_DB}
                    step={fineGainStep ? 0.1 : 1}
                    onValueChange={([value]) => {
                        if (value === undefined) {
                            return;
                        }
                        if (gainGestureStart.current === null) {
                            gainGestureStart.current = clip.gain;
                        }
                        setGainDragDb(value);
                    }}
                    onValueCommit={([value]) => {
                        if (value !== undefined) {
                            commitClipGain(value);
                        }
                    }}
                    aria-label="Clip gain"
                />
            </div>
        </div>
    );
}

export function ClipFollowActionRow({ clip }: { clip: Clip }): ReactElement {
    return (
        <div className="flex min-h-[26px] items-center gap-2">
            <label htmlFor="follow-action-select" className="flex-1 text-xs leading-4 text-text-secondary">
                Follow action
            </label>
            <DawCompactSelect
                id="follow-action-select"
                size="sidebar"
                className="w-[112px] shrink-0"
                value={clip.followAction ?? 'none'}
                onChange={(event) => {
                    void executeUserAppAction({
                        type: 'setClipFollowAction',
                        payload: {
                            clipId: clip.id,
                            followAction: parseFollowAction(event.target.value),
                        },
                    });
                }}
            >
                <option className="bg-bg-overlay" value="none">
                    None
                </option>
                <option className="bg-bg-overlay" value="stop">
                    Stop
                </option>
                <option className="bg-bg-overlay" value="play_next">
                    Play Next
                </option>
                <option className="bg-bg-overlay" value="play_previous">
                    Play Previous
                </option>
                <option className="bg-bg-overlay" value="play_first">
                    Play First
                </option>
                <option className="bg-bg-overlay" value="play_last">
                    Play Last
                </option>
                <option className="bg-bg-overlay" value="play_random">
                    Play Random
                </option>
            </DawCompactSelect>
        </div>
    );
}

export function ClipStretchModeRow({ clip }: { clip: Clip }): ReactElement {
    return (
        <div className="flex min-h-[26px] items-center gap-2">
            <label htmlFor="stretch-mode-select" className="flex-1 text-xs leading-4 text-text-secondary">
                Time stretch
            </label>
            <DawCompactSelect
                id="stretch-mode-select"
                size="sidebar"
                className="w-[112px] shrink-0"
                value={clip.stretchMode ?? 'off'}
                onChange={(event) => {
                    void executeUserAppAction({
                        type: 'setClipStretchMode',
                        payload: {
                            clipId: clip.id,
                            mode: parseStretchMode(event.target.value),
                        },
                    });
                }}
            >
                <option className="bg-bg-overlay" value="off">
                    Off
                </option>
                <option className="bg-bg-overlay" value="repitch">
                    Repitch
                </option>
                <option className="bg-bg-overlay" value="timestretch">
                    Timestretch
                </option>
            </DawCompactSelect>
        </div>
    );
}

export function ClipStatusButtons({ clip }: { clip: Clip }): ReactElement {
    return (
        <div className="mt-1 flex items-center gap-3">
            <Button
                variant="default"
                size="bar"
                grow
                type="button"
                aria-pressed={clip.muted ?? false}
                aria-label="Mute clip"
                onClick={() => {
                    void executeUserAppAction({
                        type: 'muteClip',
                        payload: {
                            clipId: clip.id,
                            muted: !(clip.muted ?? false),
                        },
                    });
                }}
            >
                Muted
            </Button>
            <Button
                variant="default"
                size="bar"
                grow
                type="button"
                aria-pressed={clip.locked ?? false}
                aria-label="Lock clip"
                onClick={() => {
                    void executeUserAppAction({
                        type: 'lockClip',
                        payload: {
                            clipId: clip.id,
                            locked: !(clip.locked ?? false),
                        },
                    });
                }}
            >
                Locked
            </Button>
        </div>
    );
}

export function ClipColorSwatches({ clip }: { clip: Clip }): ReactElement {
    return (
        <section className="flex flex-col gap-2">
            <h3 className="text-xs leading-4 text-text-secondary">Color</h3>
            <div role="radiogroup" aria-label="Clip color" className="flex items-center justify-between">
                {CLIP_COLOR_SWATCHES.map(({ value, label }) => {
                    const selected = value === clip.color;
                    return (
                        <Button
                            variant="bare"
                            size="bare"
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            aria-label={label}
                            key={value}
                            className="size-[18px] rounded-[3px] focus-visible:outline-solid focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-ring"
                            style={{
                                backgroundColor: value,
                                boxShadow: selected ? SELECTED_SWATCH_SHADOW : undefined,
                            }}
                            onClick={() => {
                                void executeUserAppAction({
                                    type: 'setClipColor',
                                    payload: { clipId: clip.id, color: value },
                                });
                            }}
                        />
                    );
                })}
            </div>
        </section>
    );
}
