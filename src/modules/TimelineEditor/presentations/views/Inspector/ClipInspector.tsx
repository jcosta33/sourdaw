import { type ReactElement, useState } from 'react';

import { getClipEndLimit } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { formatMusicalPosition } from '#/modules/Transport/useCases';

import { type Clip } from '../../../models/TrackViewTypes';
import { ClipCompactField } from '../../components/Inspector/ClipCompactField';
import { ClipWaveformPreview } from '../../components/Inspector/ClipWaveformPreview';
import { InspectorBody } from '../../components/Inspector/InspectorBody';
import { InspectorDetailHeader } from '../../components/Inspector/InspectorDetailHeader';
import { formatBeats, gripRange } from '../../helpers/waveformGrips';
import { useMeterInput } from '../../hooks/useMeterInput';

import { ClipAnalyzeFoldRow, ClipAudioAiSection } from './ClipAudioAiSection';
import { ClipAudioSourceRow, useClipAudioPreview } from './ClipAudioSourceRow';
import { ClipGainEnvelopeSection } from './ClipGainEnvelopeSection';
import {
    ClipColorSwatches,
    ClipFollowActionRow,
    ClipGainSection,
    ClipStatusButtons,
    ClipStretchModeRow,
} from './ClipInspectorControls';
import { ClipMidiAiSection } from './ClipMidiAiSection';
import { ClipTitle } from './ClipTitle';
import { InspectorFoldRow } from './InspectorFoldRow';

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

function parseNonNegativeOffset(text: string, toBeat: (offset: number) => number): number | null {
    const trimmed = text.trim();
    if (trimmed === '') {
        return null;
    }
    const parsed = Number.parseFloat(trimmed.replaceAll('−', '-'));
    if (!Number.isFinite(parsed) || parsed < 0) {
        return null;
    }
    return toBeat(parsed);
}

function formatOffsetInput(offset: number): string {
    return String(Number(offset.toFixed(2)));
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
    const trimStartOffset = (beat: number): number => Math.max(0, baseOffset + (beat - clip.startBeat));
    const trimEndAnchor = trim.endLimit ?? clip.endBeat;
    const trimEndOffset = (beat: number): number => Math.max(0, trimEndAnchor - beat);
    const liveStartOffsetBeats = trimStartOffset(trim.trimStartSlider.value);
    const sourceTotalBeats = Math.max(baseOffset + duration, baseOffset + (trimEndAnchor - clip.startBeat));

    return {
        baseOffset,
        liveStartOffsetBeats,
        trimStartOffset,
        trimEndAnchor,
        trimEndOffset,
        sourceTotalBeats,
    };
}

function ClipFadeFields({
    clip,
    duration,
    fade,
}: {
    clip: Clip;
    duration: number;
    fade: ReturnType<typeof useFadeGestures>;
}): ReactElement {
    return (
        <>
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
        </>
    );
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
            <ClipFadeFields clip={clip} duration={duration} fade={fade} />
            <ClipCompactField
                label="Trim start"
                ariaLabel="Trim clip start"
                value={trim.trimStartSlider.value}
                min={trim.trimStartSlider.min}
                max={trim.trimStartSlider.max}
                step={0.25}
                displayValue={formatBeats(metrics.trimStartOffset(trim.trimStartSlider.value))}
                formatInput={(beat) => formatOffsetInput(metrics.trimStartOffset(beat))}
                parseInput={(text) =>
                    parseNonNegativeOffset(text, (offset) => clip.startBeat + (offset - metrics.baseOffset))
                }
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
                displayValue={formatBeats(metrics.trimEndOffset(trim.trimEndSlider.value))}
                formatInput={(beat) => formatOffsetInput(metrics.trimEndOffset(beat))}
                parseInput={(text) => parseNonNegativeOffset(text, (offset) => metrics.trimEndAnchor - offset)}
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
                trimStartOffsetBeats={metrics.liveStartOffsetBeats}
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
    const baseOffset = clip.midiOffsetBeats ?? 0;
    const trimStartOffset = (beat: number): number => Math.max(0, baseOffset + (beat - clip.startBeat));
    const endOffset = Math.max(0, clip.endBeat - trim.trimEndSlider.value);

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
                    displayValue={formatBeats(trimStartOffset(trim.trimStartSlider.value))}
                    formatInput={(beat) => formatOffsetInput(trimStartOffset(beat))}
                    parseInput={(text) =>
                        parseNonNegativeOffset(text, (offset) => clip.startBeat + (offset - baseOffset))
                    }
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
                    displayValue={formatBeats(endOffset)}
                    formatInput={(beat) => formatOffsetInput(Math.max(0, clip.endBeat - beat))}
                    parseInput={(text) => parseNonNegativeOffset(text, (offset) => clip.endBeat - offset)}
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
