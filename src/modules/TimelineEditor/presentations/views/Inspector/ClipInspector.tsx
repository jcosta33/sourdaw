import { type ReactElement, useEffect, useRef, useState } from 'react';

import { CLIP_COLOR_SWATCHES } from '#/components/daw/colorPresets';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawValueReadout } from '#/components/daw/DawValueReadout';
import { Button } from '#/components/ui/button';
import { Slider } from '#/components/ui/slider';
import { getClipEndLimit } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { formatMusicalLengthParts, formatMusicalPosition, measureMusicalLength } from '#/modules/Transport/useCases';
import { dbToGain, formatGainDb, gainToDb, SEND_MIN_DB } from '#/utils/audioLevelLaw';

import { type Clip, type FollowAction, type StretchMode } from '../../../models/TrackViewTypes';
import { ClipCompactField } from '../../components/Inspector/ClipCompactField';
import { ClipWaveformPreview } from '../../components/Inspector/ClipWaveformPreview';
import { InspectorBody } from '../../components/Inspector/InspectorBody';
import { InspectorDetailHeader } from '../../components/Inspector/InspectorDetailHeader';
import { formatBeats, gripRange } from '../../helpers/waveformGrips';
import { useMeterInput } from '../../hooks/useMeterInput';

import { claimRemoveKey } from './claimRemoveKey';
import { ClipAnalyzeFoldRow, ClipAudioAiSection } from './ClipAudioAiSection';
import { ClipAudioSourceRow, useClipAudioPreview } from './ClipAudioSourceRow';
import { ClipGainEnvelopeSection } from './ClipGainEnvelopeSection';
import { ClipMidiAiSection } from './ClipMidiAiSection';
import { ClipTitle } from './ClipTitle';
import { InspectorFoldRow } from './InspectorFoldRow';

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

type TrimDrag = { value: number; min: number; max: number };
type TrimBounds = { min: number; max: number };

function nextTrimDrag(current: TrimDrag | null, value: number, bounds: TrimBounds): TrimDrag {
    if (current !== null) {
        return { ...current, value };
    }
    return { value, min: bounds.min, max: bounds.max };
}

function activeTrimSliderState(drag: TrimDrag | null, value: number, bounds: TrimBounds): TrimDrag {
    if (drag !== null) {
        return drag;
    }
    return { value, min: bounds.min, max: bounds.max };
}

/** An uncommitted fade drag, with the stored fade it moved away from. */
type FadeDrag = { from: number; value: number };

function shownFade(drag: FadeDrag | null, stored: number): number {
    return drag !== null && drag.from === stored ? drag.value : stored;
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

function useTrimGestures(clip: Clip) {
    const [trimStartDrag, setTrimStartDrag] = useState<TrimDrag | null>(null);
    const [trimEndDrag, setTrimEndDrag] = useState<TrimDrag | null>(null);
    const endLimit = getClipEndLimit(clip.id);
    const trimStartBounds = gripRange('start', clip, null);
    const trimEndBounds = gripRange('end', clip, endLimit);
    const trimStartSlider = activeTrimSliderState(trimStartDrag, clip.startBeat, trimStartBounds);
    const trimEndSlider = activeTrimSliderState(trimEndDrag, clip.endBeat, trimEndBounds);

    const commitTrimStart = (beat: number): void => {
        setTrimStartDrag(null);
        if (beat === clip.startBeat) {
            return;
        }
        void executeUserAppAction({
            type: 'trimClipStart',
            payload: { clipId: clip.id, newStartBeat: beat },
        });
    };

    const commitTrimEnd = (beat: number): void => {
        setTrimEndDrag(null);
        if (beat === clip.endBeat) {
            return;
        }
        void executeUserAppAction({
            type: 'trimClipEnd',
            payload: { clipId: clip.id, newEndBeat: beat },
        });
    };

    const previewTrimStart = (beat: number): void => {
        setTrimStartDrag((current) => nextTrimDrag(current, beat, trimStartBounds));
    };

    const previewTrimEnd = (beat: number): void => {
        setTrimEndDrag((current) => nextTrimDrag(current, beat, trimEndBounds));
    };

    const cancelTrimPreviews = (): void => {
        setTrimStartDrag(null);
        setTrimEndDrag(null);
    };

    return {
        endLimit,
        trimStartSlider,
        trimEndSlider,
        previewTrimStart,
        previewTrimEnd,
        commitTrimStart,
        commitTrimEnd,
        cancelTrimPreviews,
    };
}

function useFadeGestures(clip: Clip) {
    const [fadeInDrag, setFadeInDrag] = useState<FadeDrag | null>(null);
    const [fadeOutDrag, setFadeOutDrag] = useState<FadeDrag | null>(null);
    const shownFadeIn = shownFade(fadeInDrag, clip.fadeInBeats);
    const shownFadeOut = shownFade(fadeOutDrag, clip.fadeOutBeats);

    const commitFade = (fadeInBeats: number, fadeOutBeats: number): void => {
        setFadeInDrag(null);
        setFadeOutDrag(null);
        if (fadeInBeats === clip.fadeInBeats && fadeOutBeats === clip.fadeOutBeats) {
            return;
        }
        void executeUserAppAction({
            type: 'setClipFade',
            payload: {
                clipId: clip.id,
                fadeInBeats,
                fadeOutBeats,
                expectedFadeInBeats: clip.fadeInBeats,
                expectedFadeOutBeats: clip.fadeOutBeats,
            },
        });
    };

    const cancelFadePreviews = (): void => {
        setFadeInDrag(null);
        setFadeOutDrag(null);
    };

    return {
        shownFadeIn,
        shownFadeOut,
        previewFadeIn: (value: number) => setFadeInDrag({ from: clip.fadeInBeats, value }),
        previewFadeOut: (value: number) => setFadeOutDrag({ from: clip.fadeOutBeats, value }),
        commitFade,
        cancelFadePreviews,
    };
}

function ClipGainSection({ clip, meter }: { clip: Clip; meter: ReturnType<typeof useMeterInput> }): ReactElement {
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

function ClipFollowActionRow({ clip }: { clip: Clip }): ReactElement {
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

function ClipStretchModeRow({ clip }: { clip: Clip }): ReactElement {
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

function ClipStatusButtons({ clip }: { clip: Clip }): ReactElement {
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

const SELECTED_SWATCH_SHADOW =
    'inset 0 0 0 1.5px var(--color-text-primary), inset 0 0 0 4px var(--color-bg-panel)';

function ClipColorSwatches({ clip }: { clip: Clip }): ReactElement {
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

function computeAudioPreviewMetrics({
    clip,
    trim,
    duration,
}: {
    clip: Clip;
    trim: ReturnType<typeof useTrimGestures>;
    duration: number;
}) {
    const baseOffset = clip.audioOffsetBeats ?? 0;
    let trimStartDisplay = trim.trimStartSlider.value;
    if (clip.audioOffsetBeats !== undefined) {
        trimStartDisplay = Math.max(0, clip.audioOffsetBeats + (trim.trimStartSlider.value - clip.startBeat));
    }
    let trimEndDisplay = trim.trimEndSlider.value;
    if (trim.endLimit !== null) {
        trimEndDisplay = Math.max(0, trim.endLimit - trim.trimEndSlider.value);
    }
    let sourceTotalBeats = baseOffset + duration;
    if (trim.endLimit !== null) {
        sourceTotalBeats = Math.max(sourceTotalBeats, baseOffset + (trim.endLimit - clip.startBeat));
    }

    return { baseOffset, trimStartDisplay, trimEndDisplay, sourceTotalBeats };
}

function ClipAudioFieldsGrid({
    clip,
    meter,
    duration,
    trim,
    fade,
    metrics,
}: {
    clip: Clip;
    meter: ReturnType<typeof useMeterInput>;
    duration: number;
    trim: ReturnType<typeof useTrimGestures>;
    fade: ReturnType<typeof useFadeGestures>;
    metrics: ReturnType<typeof computeAudioPreviewMetrics>;
}): ReactElement {
    return (
        <div className="grid grid-cols-2 gap-x-3 gap-y-2.5">
            <ClipCompactField
                label="Fade in"
                ariaLabel="Fade in duration"
                value={fade.shownFadeIn}
                min={0}
                max={duration / 2}
                step={0.25}
                displayValue={formatBeats(fade.shownFadeIn)}
                onPreview={fade.previewFadeIn}
                onPreviewCancel={fade.cancelFadePreviews}
                onCommit={(value) => fade.commitFade(value, clip.fadeOutBeats)}
            />
            <ClipCompactField
                label="Fade out"
                ariaLabel="Fade out duration"
                value={fade.shownFadeOut}
                min={0}
                max={duration / 2}
                step={0.25}
                displayValue={formatBeats(fade.shownFadeOut)}
                onPreview={fade.previewFadeOut}
                onPreviewCancel={fade.cancelFadePreviews}
                onCommit={(value) => fade.commitFade(clip.fadeInBeats, value)}
            />
            <ClipCompactField
                label="Trim start"
                ariaLabel="Trim clip start"
                value={trim.trimStartSlider.value}
                min={trim.trimStartSlider.min}
                max={trim.trimStartSlider.max}
                step={0.25}
                displayValue={formatBeats(metrics.trimStartDisplay)}
                onPreview={trim.previewTrimStart}
                onPreviewCancel={trim.cancelTrimPreviews}
                onCommit={trim.commitTrimStart}
            />
            <ClipCompactField
                label="Trim end"
                ariaLabel="Trim clip end"
                value={trim.trimEndSlider.value}
                min={trim.trimEndSlider.min}
                max={trim.trimEndSlider.max}
                step={0.25}
                displayValue={formatBeats(metrics.trimEndDisplay)}
                onPreview={trim.previewTrimEnd}
                onPreviewCancel={trim.cancelTrimPreviews}
                onCommit={trim.commitTrimEnd}
            />
            <ClipCompactField
                label="Start"
                displayValue={formatMusicalPosition({ ...meter, beat: clip.startBeat })}
                readOnly
            />
            <ClipCompactField
                label="End"
                displayValue={formatMusicalPosition({ ...meter, beat: clip.endBeat })}
                readOnly
            />
        </div>
    );
}

function ClipAudioPreviewSection({
    clip,
    trackColor,
    meter,
}: {
    clip: Clip;
    trackColor: string;
    meter: ReturnType<typeof useMeterInput>;
}): ReactElement {
    const duration = clip.endBeat - clip.startBeat;
    const trim = useTrimGestures(clip);
    const fade = useFadeGestures(clip);
    const preview = useClipAudioPreview(clip.audioBufferId);
    const metrics = computeAudioPreviewMetrics({ clip, trim, duration });
    const fadeSummary = `fade in ${formatBeats(fade.shownFadeIn)}, fade out ${formatBeats(fade.shownFadeOut)}`;
    const previewLabel = `${clip.name}: ${fadeSummary}`;

    return (
        <div className="flex flex-col gap-2.5">
            <ClipWaveformPreview
                peaks={preview.peaks}
                clipColor={clip.color || trackColor}
                startBeat={trim.trimStartSlider.value}
                endBeat={trim.trimEndSlider.value}
                fadeInBeats={fade.shownFadeIn}
                fadeOutBeats={fade.shownFadeOut}
                trimStartOffsetBeats={metrics.baseOffset}
                sourceTotalBeats={metrics.sourceTotalBeats}
                trimStartMin={trim.trimStartSlider.min}
                trimStartMax={trim.trimStartSlider.max}
                trimEndMin={trim.trimEndSlider.min}
                trimEndMax={trim.trimEndSlider.max}
                ariaLabel={previewLabel}
                onFadeInPreview={fade.previewFadeIn}
                onFadeInCommit={(value) => fade.commitFade(value, clip.fadeOutBeats)}
                onFadeOutPreview={fade.previewFadeOut}
                onFadeOutCommit={(value) => fade.commitFade(clip.fadeInBeats, value)}
                onTrimStartPreview={trim.previewTrimStart}
                onTrimStartCommit={trim.commitTrimStart}
                onTrimEndPreview={trim.previewTrimEnd}
                onTrimEndCommit={trim.commitTrimEnd}
                onPreviewCancel={() => {
                    fade.cancelFadePreviews();
                    trim.cancelTrimPreviews();
                }}
            />
            <ClipAudioFieldsGrid
                clip={clip}
                meter={meter}
                duration={duration}
                trim={trim}
                fade={fade}
                metrics={metrics}
            />
        </div>
    );
}

function AudioClipBody({
    clip,
    trackId,
    trackColor,
    meter,
}: {
    clip: Clip;
    trackId: string;
    trackColor: string;
    meter: ReturnType<typeof useMeterInput>;
}): ReactElement {
    const duration = clip.endBeat - clip.startBeat;

    return (
        <>
            <ClipGainSection clip={clip} meter={meter} />
            <ClipAudioPreviewSection clip={clip} trackColor={trackColor} meter={meter} />
            <div className="flex flex-col gap-1.5">
                <ClipGainEnvelopeSection clipId={clip.id} duration={duration} />
                <ClipStretchModeRow clip={clip} />
                <ClipFollowActionRow clip={clip} />
                <ClipStatusButtons clip={clip} />
            </div>
            <ClipAudioAiSection clip={clip} trackId={trackId} />
            <ClipColorSwatches clip={clip} />
            <div>
                <ClipAnalyzeFoldRow clip={clip} />
                <ClipAudioSourceRow audioBufferId={clip.audioBufferId} />
            </div>
        </>
    );
}

function MidiClipBody({ clip, meter }: { clip: Clip; meter: ReturnType<typeof useMeterInput> }): ReactElement {
    const trim = useTrimGestures(clip);

    return (
        <>
            <div className="grid grid-cols-2 gap-x-3 gap-y-2.5">
                <ClipCompactField
                    label="Start"
                    displayValue={formatMusicalPosition({ ...meter, beat: clip.startBeat })}
                    readOnly
                />
                <ClipCompactField
                    label="End"
                    displayValue={formatMusicalPosition({ ...meter, beat: clip.endBeat })}
                    readOnly
                />
                <ClipCompactField
                    label="Trim start"
                    ariaLabel="Trim clip start"
                    value={trim.trimStartSlider.value}
                    min={trim.trimStartSlider.min}
                    max={trim.trimStartSlider.max}
                    step={0.25}
                    displayValue={formatBeats(trim.trimStartSlider.value)}
                    onPreview={trim.previewTrimStart}
                    onPreviewCancel={trim.cancelTrimPreviews}
                    onCommit={trim.commitTrimStart}
                />
                <ClipCompactField
                    label="Trim end"
                    ariaLabel="Trim clip end"
                    value={trim.trimEndSlider.value}
                    min={trim.trimEndSlider.min}
                    max={trim.trimEndSlider.max}
                    step={0.25}
                    displayValue={formatBeats(trim.trimEndSlider.value)}
                    onPreview={trim.previewTrimEnd}
                    onPreviewCancel={trim.cancelTrimPreviews}
                    onCommit={trim.commitTrimEnd}
                />
            </div>
            <div className="flex flex-col gap-1.5">
                <ClipFollowActionRow clip={clip} />
                <ClipStatusButtons clip={clip} />
            </div>
            <ClipColorSwatches clip={clip} />
            <div>
                <InspectorFoldRow name="AI Actions">
                    <ClipMidiAiSection clip={clip} />
                </InspectorFoldRow>
            </div>
        </>
    );
}

type ClipInspectorProps = {
    clip: Clip;
    trackId: string;
    trackName: string;
    trackColor: string;
    onBack: () => void;
};

export const ClipInspector = ({ clip, trackId, trackName, trackColor, onBack }: ClipInspectorProps): ReactElement => {
    const meter = useMeterInput();
    const isAudioClip = clip.type === 'audio';

    return (
        <InspectorBody>
            <InspectorDetailHeader
                title={<ClipTitle clip={clip} />}
                onBack={onBack}
                backLabel="Back to track"
                parentName={trackName}
                color={clip.color || trackColor}
                kind={isAudioClip ? 'Audio clip' : 'MIDI clip'}
            />
            {isAudioClip ? (
                <AudioClipBody clip={clip} trackId={trackId} trackColor={trackColor} meter={meter} />
            ) : (
                <MidiClipBody clip={clip} meter={meter} />
            )}
        </InspectorBody>
    );
};
