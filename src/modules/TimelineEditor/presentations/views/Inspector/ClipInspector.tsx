import { type ReactElement, useEffect, useRef, useState } from 'react';

import { CLIP_COLOR_SWATCHES } from '#/components/daw/colorPresets';
import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawReadoutRow } from '#/components/daw/DawReadoutRow';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Separator } from '#/components/ui/separator';
import { Slider } from '#/components/ui/slider';
import { CLIP_GAIN_CONTROL_LABELS, getClipEndLimit } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { formatMusicalLength, formatMusicalPosition } from '#/modules/Transport/useCases';
import { dbToGain, formatGainDb, gainToDb, SEND_MIN_DB } from '#/utils/audioLevelLaw';

import { type Clip, type FollowAction, type StretchMode } from '../../../models/TrackViewTypes';
import { ControlHeader } from '../../components/Inspector/ControlHeader';
import { InsetPanel } from '../../components/Inspector/InsetPanel';
import { InspectorBody } from '../../components/Inspector/InspectorBody';
import { InspectorDetailHeader } from '../../components/Inspector/InspectorDetailHeader';
import { gripRange } from '../../helpers/waveformGrips';
import { useMeterInput } from '../../hooks/useMeterInput';

import { ClipAudioAiSection } from './ClipAudioAiSection';
import { ClipGainEnvelopeSection } from './ClipGainEnvelopeSection';
import { ClipMidiAiSection } from './ClipMidiAiSection';
import { ClipTitle } from './ClipTitle';

/**
 * The gain slider travels in decibels: the floor is the effectively-silent
 * -60 dB (and commits as a hard 0, the way a closed send does), the ceiling is
 * `clampClipGain`'s gain-2 cap so the whole legal range is reachable.
 */
const CLIP_GAIN_MIN_DB = SEND_MIN_DB;
const CLIP_GAIN_MAX_DB = gainToDb(2);

function parseGainDbText(text: string): number | null {
    const trimmed = text.trim().toLowerCase().replaceAll('−', '-');
    if (trimmed === '-inf' || trimmed === '-infinity' || trimmed === '-∞') {
        return Number.NEGATIVE_INFINITY;
    }
    const parsed = Number.parseFloat(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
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

/**
 * A drag shows only while the clip still holds the fade it started from. Radix
 * commits nothing for a drag that ends where it began, so its value outlives the
 * gesture, and an undo or collaborator edit after it must show through.
 */
function shownFade(drag: FadeDrag | null, stored: number): number {
    return drag !== null && drag.from === stored ? drag.value : stored;
}

type ClipInspectorProps = {
    clip: Clip;
    trackId: string;
    trackName: string;
    trackColor: string;
    onBack: () => void;
};

export const ClipInspector = ({ clip, trackId, trackName, trackColor, onBack }: ClipInspectorProps): ReactElement => {
    const duration = clip.endBeat - clip.startBeat;
    const meter = useMeterInput();
    // Trim edits commit one undoable action per gesture, the same contract
    // as the gain slider and a timeline drag: the drag only moves local
    // thumb state — the store does not react mid-gesture — and the commit
    // dispatches the registered trim action once with the committed value.
    // A commit landing on the clip's current bound (an unchanged numeric
    // edit) dispatches nothing, so it consumes no undo step.
    const [trimStartDrag, setTrimStartDrag] = useState<TrimDrag | null>(null);
    const [trimEndDrag, setTrimEndDrag] = useState<TrimDrag | null>(null);
    const trimStartBounds = gripRange('start', clip, null);
    const trimEndBounds = gripRange('end', clip, getClipEndLimit(clip.id));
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

    // MIDI playback reads neither fades nor a gain envelope, so only audio
    // clips offer them. A fade edit is one undoable action per gesture: the
    // drag holds local thumb state and the commit dispatches once, guarded on
    // the fades the gesture started from (the store does not move mid-drag).
    const isAudioClip = clip.type === 'audio';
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

    // Clip gain edits are one undoable action per gesture. The drag never
    // writes the store (scheduled clips would not react mid-playthrough anyway,
    // and per-tick writes would churn project truth), so the gesture start is
    // still the live gain at commit time and can anchor the write's
    // compensable expectedGain.
    const [gainDragDb, setGainDragDb] = useState<number | null>(null);
    const gainGestureStart = useRef<number | null>(null);
    const [gainText, setGainText] = useState<string | null>(null);
    const [fineGainStep, setFineGainStep] = useState(false);

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Shift') {
                setFineGainStep(true);
            }
        };
        const onKeyUp = (event: KeyboardEvent) => {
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

    const clipGainDb = clip.gain <= 0 ? CLIP_GAIN_MIN_DB : gainToDb(clip.gain);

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

    const commitGainText = (): void => {
        if (gainText === null) {
            return;
        }
        const parsed = parseGainDbText(gainText);
        setGainText(null);
        if (parsed === null) {
            return;
        }
        commitClipGain(parsed);
    };

    return (
        <InspectorBody>
            <InspectorDetailHeader
                title={<ClipTitle clip={clip} />}
                onBack={onBack}
                backLabel="Back to track"
                parentName={trackName}
                color={trackColor}
                kind={clip.type === 'audio' ? 'Audio clip' : 'MIDI clip'}
            />
            <section>
                <DawHeaderBand compact placement="inPanel" title="Position" />
                <InsetPanel className="space-y-1.5">
                    <DawReadoutRow
                        label="Start"
                        value={formatMusicalPosition({ ...meter, beat: clip.startBeat })}
                        valueClassName="text-foreground"
                    />
                    <DawReadoutRow
                        label="End"
                        value={formatMusicalPosition({ ...meter, beat: clip.endBeat })}
                        valueClassName="text-foreground"
                    />
                    <DawReadoutRow
                        label="Length"
                        value={formatMusicalLength({ ...meter, startBeat: clip.startBeat, lengthBeats: duration })}
                        valueClassName="text-foreground"
                    />
                </InsetPanel>
            </section>
            <Separator />
            <section>
                <DawHeaderBand compact placement="inPanel" title="Trim" />
                <Stack gap={2}>
                    {/* Trim edits dispatch the registered trim actions rather
                        than the use cases directly, so undo history and the
                        handlers' inverse capture see the same edit as a
                        timeline drag. */}
                    <div>
                        <ControlHeader className="mb-1" label="Trim Start" />
                        <Slider
                            value={[trimStartSlider.value]}
                            onValueChange={([value]) => {
                                if (value !== undefined) {
                                    setTrimStartDrag((current) => nextTrimDrag(current, value, trimStartBounds));
                                }
                            }}
                            onValueCommit={([value]) => {
                                if (value !== undefined) {
                                    commitTrimStart(value);
                                }
                            }}
                            min={trimStartSlider.min}
                            max={trimStartSlider.max}
                            step={0.25}
                            aria-label="Trim clip start"
                        />
                    </div>
                    <div>
                        <ControlHeader className="mb-1" label="Trim End" />
                        <Slider
                            value={[trimEndSlider.value]}
                            onValueChange={([value]) => {
                                if (value !== undefined) {
                                    setTrimEndDrag((current) => nextTrimDrag(current, value, trimEndBounds));
                                }
                            }}
                            onValueCommit={([value]) => {
                                if (value !== undefined) {
                                    commitTrimEnd(value);
                                }
                            }}
                            min={trimEndSlider.min}
                            max={trimEndSlider.max}
                            step={0.25}
                            aria-label="Trim clip end"
                        />
                    </div>
                </Stack>
            </section>
            {isAudioClip ? (
                <>
                    <Separator />
                    <section>
                        <DawHeaderBand compact placement="inPanel" title="Fades" />
                        <Stack gap={2}>
                            <div>
                                <ControlHeader
                                    className="mb-1"
                                    label="Fade In"
                                    value={`${shownFadeIn.toFixed(2)} beats`}
                                    valueClassName="text-foreground"
                                />
                                <Slider
                                    value={[shownFadeIn]}
                                    onValueChange={([value]) => {
                                        if (value !== undefined) {
                                            setFadeInDrag({ from: clip.fadeInBeats, value });
                                        }
                                    }}
                                    onValueCommit={([value]) => {
                                        if (value !== undefined) {
                                            commitFade(value, clip.fadeOutBeats);
                                        }
                                    }}
                                    max={duration / 2}
                                    step={0.25}
                                    aria-label="Fade in duration"
                                />
                            </div>
                            <div>
                                <ControlHeader
                                    className="mb-1"
                                    label="Fade Out"
                                    value={`${shownFadeOut.toFixed(2)} beats`}
                                    valueClassName="text-foreground"
                                />
                                <Slider
                                    value={[shownFadeOut]}
                                    onValueChange={([value]) => {
                                        if (value !== undefined) {
                                            setFadeOutDrag({ from: clip.fadeOutBeats, value });
                                        }
                                    }}
                                    onValueCommit={([value]) => {
                                        if (value !== undefined) {
                                            commitFade(clip.fadeInBeats, value);
                                        }
                                    }}
                                    max={duration / 2}
                                    step={0.25}
                                    aria-label="Fade out duration"
                                />
                            </div>
                        </Stack>
                    </section>
                </>
            ) : null}
            <Separator />
            <section>
                <DawHeaderBand compact placement="inPanel" title={CLIP_GAIN_CONTROL_LABELS.section} />
                <div>
                    <ControlHeader
                        className="mb-1"
                        label={CLIP_GAIN_CONTROL_LABELS.control}
                        value={gainDragDb === null ? `${formatGainDb(clip.gain)} dB` : `${gainDragDb.toFixed(1)} dB`}
                        valueClassName="text-foreground"
                    />
                    <Row align="center" gap={2}>
                        <div className="grow">
                            <Slider
                                value={[gainDragDb ?? clipGainDb]}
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
                                min={CLIP_GAIN_MIN_DB}
                                max={CLIP_GAIN_MAX_DB}
                                step={fineGainStep ? 0.1 : 1}
                                aria-label="Clip gain"
                            />
                        </div>
                        <DawCompactInput
                            value={gainText ?? formatGainDb(clip.gain)}
                            onChange={(event) => setGainText(event.target.value)}
                            onBlur={commitGainText}
                            onKeyDown={(event) => {
                                if (event.nativeEvent.isComposing) {
                                    return;
                                }
                                if (event.key === 'Enter') {
                                    commitGainText();
                                }
                                if (event.key === 'Escape') {
                                    setGainText(null);
                                }
                            }}
                            size="micro"
                            className="w-14"
                            aria-label="Clip gain value"
                        />
                    </Row>
                </div>
            </section>
            {isAudioClip ? (
                <>
                    <Separator />
                    <ClipGainEnvelopeSection clipId={clip.id} duration={duration} />
                </>
            ) : null}
            <Separator />
            <section>
                <DawHeaderBand compact placement="inPanel" title="Color" />
                <Row align="stretch" gap={1}>
                    {CLIP_COLOR_SWATCHES.map(({ value, label }) => (
                        <Button
                            variant="bare"
                            size="bare"
                            type="button"
                            key={value || 'default'}
                            className="size-4 rounded-full border border-border/50 hover:ring-1 hover:ring-foreground/30"
                            style={{
                                backgroundColor: value || 'var(--color-muted)',
                                outline: value === clip.color ? '2px solid white' : 'none',
                                outlineOffset: '1px',
                            }}
                            onClick={() => {
                                void executeUserAppAction({
                                    type: 'setClipColor',
                                    payload: { clipId: clip.id, color: value },
                                });
                            }}
                            aria-label={label}
                        />
                    ))}
                </Row>
            </section>
            <Separator />
            <section>
                <DawHeaderBand compact placement="inPanel" title="Properties" />
                <InsetPanel className="space-y-1.5">
                    <DawReadoutRow label="Type" value={clip.type} valueClassName="text-foreground capitalize" />
                    <DawReadoutRow
                        label="Track"
                        value={trackName}
                        labelClassName="shrink-0"
                        valueClassName="min-w-0 truncate text-foreground"
                        title={trackName}
                    />
                    <Row justify="between">
                        <label className="text-[10px] text-muted-foreground" htmlFor="follow-action-select">
                            Follow Action
                        </label>
                        <DawCompactSelect
                            id="follow-action-select"
                            size="micro"
                            align="right"
                            className="text-[10px]"
                            value={clip.followAction ?? 'none'}
                            onChange={(event) => {
                                const val = event.target.value === 'none' ? null : (event.target.value as FollowAction);
                                void executeUserAppAction({
                                    type: 'setClipFollowAction',
                                    payload: {
                                        clipId: clip.id,
                                        followAction: val,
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
                    </Row>
                    <Row justify="between">
                        <label className="text-[10px] text-muted-foreground" htmlFor="clip-muted-checkbox">
                            Muted
                        </label>
                        <DawCompactCheckbox
                            id="clip-muted-checkbox"
                            checked={clip.muted ?? false}
                            onChange={(event) => {
                                void executeUserAppAction({
                                    type: 'muteClip',
                                    payload: {
                                        clipId: clip.id,
                                        muted: event.target.checked,
                                    },
                                });
                            }}
                            aria-label="Mute clip"
                        />
                    </Row>
                    <Row justify="between">
                        <label className="text-[10px] text-muted-foreground" htmlFor="clip-locked-checkbox">
                            Locked
                        </label>
                        <DawCompactCheckbox
                            id="clip-locked-checkbox"
                            checked={clip.locked ?? false}
                            onChange={(event) => {
                                void executeUserAppAction({
                                    type: 'lockClip',
                                    payload: {
                                        clipId: clip.id,
                                        locked: event.target.checked,
                                    },
                                });
                            }}
                            aria-label="Lock clip"
                        />
                    </Row>
                    {clip.type === 'audio' ? (
                        <>
                            <DawReadoutRow
                                label="Audio Source"
                                value={clip.audioBufferId ? `${clip.audioBufferId.slice(0, 16)}…` : 'none'}
                                valueClassName="max-w-24 truncate text-foreground"
                            />
                            <Row justify="between">
                                <label className="text-[10px] text-muted-foreground" htmlFor="stretch-mode-select">
                                    Time Stretch
                                </label>
                                <DawCompactSelect
                                    id="stretch-mode-select"
                                    size="micro"
                                    align="right"
                                    className="text-[10px]"
                                    value={clip.stretchMode ?? 'off'}
                                    onChange={(event) => {
                                        void executeUserAppAction({
                                            type: 'setClipStretchMode',
                                            payload: {
                                                clipId: clip.id,
                                                mode: event.target.value as StretchMode,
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
                            </Row>
                        </>
                    ) : null}
                </InsetPanel>
            </section>
            {clip.type === 'audio' ? (
                <>
                    <Separator />
                    <ClipAudioAiSection clip={clip} trackId={trackId} />
                </>
            ) : null}
            {clip.type === 'midi' ? (
                <>
                    <Separator />
                    <ClipMidiAiSection clip={clip} />
                </>
            ) : null}
        </InspectorBody>
    );
};
