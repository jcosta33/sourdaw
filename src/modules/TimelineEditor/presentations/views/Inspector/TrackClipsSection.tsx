import { type ReactElement } from 'react';

import { Check, GripVertical, X, Sparkles } from 'lucide-react';

import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { DawMicroBadge } from '#/components/daw/DawMicroBadge';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { acceptGhostClip, dismissGhostClip } from '#/modules/Arrangement/useCases';
import { getBarNumberAtBeat } from '#/modules/Transport/useCases';
import { MIDI_CLIP_DRAG_MIME_TYPE } from '#/utils/midiClipDrag';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../../models/TrackViewTypes';
import { MetaText } from '../../components/Inspector/MetaText';
import { useMeterInput } from '../../hooks/useMeterInput';

import { claimRemoveKey } from './claimRemoveKey';
import { InspectorFoldRow } from './InspectorFoldRow';

type TrackClipsSectionProps = {
    track: Track;
    onSelectClip: (id: string) => void;
};

const CLIP_ROW_CLASS = 'relative flex flex-col justify-center rounded px-1.5 py-1 hover:bg-choice-fill-hover';

function clipRowClass(isGhost: boolean | undefined): string {
    return cn(CLIP_ROW_CLASS, isGhost ? 'border border-dashed border-choice-edge' : '');
}

export const TrackClipsSection = ({ track, onSelectClip }: TrackClipsSectionProps): ReactElement => {
    const meter = useMeterInput();

    return (
        <InspectorFoldRow
            name="Clips"
            value={String(track.clips.length)}
            needsAttention={track.clips.some((clip) => clip.isGhost)}
        >
            {track.clips.length > 0 ? (
                <div className="grid grid-cols-1 @md:grid-cols-2 gap-1.5">
                    {track.clips.map((clip) => (
                        <div
                            key={clip.id}
                            role="presentation"
                            className={clipRowClass(clip.isGhost)}
                            // Also covers the groove grip and the ghost keys inside the row.
                            onKeyDown={claimRemoveKey}
                        >
                            <button
                                type="button"
                                className="absolute inset-0 z-0 cursor-pointer rounded outline-none focus-visible:ring-1 focus-visible:ring-border-focus"
                                aria-label={`Select ${clip.name}`}
                                onClick={() => onSelectClip(clip.id)}
                            />
                            <Row gap={1.5} className="pointer-events-none">
                                {clip.isGhost ? (
                                    <Sparkles className="size-3 text-[var(--color-accent-lavender)] shrink-0" />
                                ) : null}
                                <span className="text-xs text-foreground font-medium truncate">{clip.name}</span>
                                {clip.isGhost ? <DawMicroBadge tone="primary">Ghost</DawMicroBadge> : null}
                                {clip.type === 'midi' && !clip.isGhost ? (
                                    <Button
                                        variant="bare"
                                        size="bare"
                                        type="button"
                                        draggable
                                        aria-label={`Select or drag ${clip.name} as groove source`}
                                        className="relative z-10 pointer-events-auto ml-auto shrink-0 cursor-grab rounded-sm p-0.5 text-muted-foreground hover:text-foreground active:cursor-grabbing"
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            onSelectClip(clip.id);
                                        }}
                                        onDragStart={(event) => {
                                            event.stopPropagation();
                                            event.dataTransfer.effectAllowed = 'copy';
                                            event.dataTransfer.setData(MIDI_CLIP_DRAG_MIME_TYPE, clip.id);
                                            event.dataTransfer.setData('text/plain', clip.id);
                                        }}
                                    >
                                        <GripVertical aria-hidden="true" className="size-3" />
                                    </Button>
                                ) : null}
                            </Row>
                            <MetaText className="pointer-events-none">
                                bar {getBarNumberAtBeat({ ...meter, beat: clip.startBeat })}–
                                {getBarNumberAtBeat({ ...meter, beat: clip.endBeat })}
                            </MetaText>
                            {clip.isGhost ? (
                                <Row
                                    gap={1}
                                    className="relative z-10 pointer-events-auto mt-1.5 border-t border-border/30 pt-1.5"
                                >
                                    <Button
                                        variant="default"
                                        size="xs"
                                        className="h-5 flex-1 bg-[var(--color-accent-lavender)]/(--label-tint-share) hover:bg-[var(--color-accent-lavender)]/(--label-tint-hover-share) text-[var(--color-accent-lavender)]"
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            acceptGhostClip(clip.id);
                                        }}
                                    >
                                        <Check className="size-3 mr-1" /> Accept
                                    </Button>
                                    <Button
                                        variant="ghost"
                                        size="xs"
                                        className="h-5 flex-1 text-muted-foreground hover:text-destructive"
                                        onClick={(event) => {
                                            event.stopPropagation();
                                            dismissGhostClip(clip.id);
                                        }}
                                    >
                                        <X className="size-3 mr-1" /> Dismiss
                                    </Button>
                                </Row>
                            ) : null}
                        </div>
                    ))}
                </div>
            ) : (
                <DawEmptyState
                    compact
                    plain
                    title="No clips on this track"
                    description="Record, drag in, or generate a clip to start editing."
                />
            )}
        </InspectorFoldRow>
    );
};
