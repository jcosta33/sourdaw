import { type ReactElement, useId, useRef, useState } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuInlineEditor } from '#/components/daw/DawMenuInlineEditor';
import { DawMenuButton, DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { DawSwatchRow } from '#/components/daw/DawSwatchRow';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { logger } from '#/infra/logger/appLogger';
import { useStore } from '#/infra/store/useStore';
import { handleAiDenoiseClip } from '#/modules/AiGeneration/useCases';
import { runAiActionWithToast } from '#/modules/AiRuntime/useCases';
import { detectTempo } from '#/modules/AudioAnalysis/useCases';
import { executeAppAction, executeAppActionBatch, executeUserAppAction } from '#/modules/Command/useCases';
import {
    projectRevisionMatchesLiveIgnoringSaveWrites,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { setWorkspaceMode } from '#/modules/WorkspaceShell/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { MENU_MARGIN_SLOT_CLASS_NAME } from '#/utils/Styles/menuShape';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { CLIP_COLOR_OPTIONS } from '../../models/ColorPalette';
import { clipSelectionStore, defaultClipSelectionState } from '../../stores/clipSelectionStore';
import { trackStore, defaultTrackState } from '../../stores/trackStore';
import { deleteClips } from '../../useCases/clip/deleteClips';
import { duplicateSelectedClipsForward } from '../../useCases/clip/duplicateSelectedClipsForward';
import { copySelectedClip } from '../../useCases/clipboard/copySelectedClip';
import { toggleInlineEditing } from '../../useCases/clipEditing/toggleInlineEditing';
import { selectClip } from '../../useCases/clipSelection/selectClip';
import { exportMidiClip } from '../../useCases/exportMidiClip';

/** A clip with no colour of its own is stored as `''`, which paints nothing, so that chip names its paint. */
const CLIP_SWATCHES = CLIP_COLOR_OPTIONS.map((color) => ({
    value: color,
    label: color || 'Default color',
    paint: color ? undefined : 'var(--color-muted)',
}));

const readClipColor = (clip: { color: string } | undefined): string | undefined => clip?.color;

/** The MIDI export entry's tooltip and its accessible description, so both read one sentence. */
const MIDI_EXPORT_DISCLOSURE =
    'Exported MIDI uses song positions from beat 0, so a later clip keeps the silence before it. Pitch bends are omitted.';

type ClipContextMenuProps = {
    x: number;
    y: number;
    clipId: string;
    splitBeat: number;
    onClose: () => void;
};

export const ClipContextMenu = ({ x, y, clipId, splitBeat, onClose }: ClipContextMenuProps): ReactElement => {
    const menuRef = useRef<HTMLDivElement>(null);
    useContextMenuDismiss(menuRef, onClose);

    const trackState = useStore(trackStore, defaultTrackState);
    const clipSelection = useStore(clipSelectionStore, defaultClipSelectionState);

    const clip = trackState.tracks.flatMap((track) => track.clips).find((candidate) => candidate.id === clipId);
    const [isRenaming, setIsRenaming] = useState(false);
    const [newName, setNewName] = useState(clip?.name ?? '');
    const [isMidiExportTooltipOpen, setIsMidiExportTooltipOpen] = useState(false);
    const midiExportDisclosureId = useId();
    const isMidi = clip?.type === 'midi';
    const isAudio = clip?.type === 'audio';
    const isLocked = clip?.locked ?? false;
    const isMuted = clip?.muted ?? false;
    const selectedIds = clipSelection.selectedClipIds ?? [];
    const multiSelected = selectedIds.length > 1 && selectedIds.includes(clipId);

    const act = (fn: () => void) => () => {
        fn();
        onClose();
    };

    const setClipColor = (color: string): void => {
        void executeUserAppAction({ type: 'setClipColor', payload: { clipId, color } });
        onClose();
    };

    // Delete and a multi-clip Duplicate share the keyboard's use cases, so the menu and the
    // shortcut act on a selection the same way: one batch, one undo step (#3622, #8033).
    const deleteSelected = () => {
        void deleteClips(multiSelected ? selectedIds : [clipId]).catch((error: unknown) => {
            logger.error(new Error('Clip menu delete failed', { cause: error }));
        });
    };

    const duplicateSelected = () => {
        if (multiSelected) {
            void duplicateSelectedClipsForward(selectedIds).catch((error: unknown) => {
                logger.error(new Error('Clip menu duplicate failed', { cause: error }));
            });
            return;
        }
        void executeUserAppAction(
            { type: 'duplicateClip', payload: { clipId } },
            { groupId: `clip-menu-duplicate-${crypto.randomUUID()}`, groupLabel: 'Duplicate 1 clip' }
        );
    };

    const renderAudioActions = (): ReactElement => (
        <>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => void executeUserAppAction({ type: 'normalizeClip', payload: { clipId } }))}
            >
                Normalize
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => void executeUserAppAction({ type: 'reverseClip', payload: { clipId } }))}
            >
                Reverse
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({
                        type: 'stripSilence',
                        payload: { clipId },
                    });
                })}
            >
                Strip Silence
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({ type: 'fitClipToBeats', payload: { clipId, targetBeats: 4 } });
                })}
            >
                Fit to 1 Bar
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({ type: 'fitClipToBeats', payload: { clipId, targetBeats: 8 } });
                })}
            >
                Fit to 2 Bars
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({ type: 'fitClipToBeats', payload: { clipId, targetBeats: 16 } });
                })}
            >
                Fit to 4 Bars
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    if (clip?.audioBufferId) {
                        const bpm = detectTempo(clip.audioBufferId);
                        if (bpm) {
                            notifyUser(`Detected tempo: ${bpm} BPM`);
                        } else {
                            notifyUser('Could not detect tempo');
                        }
                    }
                })}
            >
                Detect Tempo
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    if (clip?.audioBufferId) {
                        void executeUserAppAction({ type: 'detectKey', payload: { clipId } });
                    }
                })}
            >
                Detect Key
            </DawMenuButton>
            <DawMenuSeparator />
            <DawMenuMutedRow tone="strong">
                <span className={MENU_MARGIN_SLOT_CLASS_NAME}>
                    <span className="inline-block size-2.5 rounded-full bg-[var(--color-accent-cyan)]/60" />
                </span>
                AI
            </DawMenuMutedRow>
            <DawMenuButton
                role="menuitem"
                leadingContent={<span className="text-[var(--color-accent-cyan)]">✦</span>}
                onClick={act(() => {
                    const projectRevision = settlePendingProjectWritesAndCaptureRevision();
                    void runAiActionWithToast(
                        async () => {
                            const result = await executeAppActionBatch([{ type: 'audioToMidi', payload: { clipId } }], {
                                source: 'manual',
                                shouldExecute: () => projectRevisionMatchesLiveIgnoringSaveWrites(projectRevision),
                            });
                            if (result.status === 'executed' || result.status === 'executed-with-warning') {
                                return;
                            }
                            if ('reason' in result) {
                                throw new Error(result.reason);
                            }
                            if (result.status === 'no-op') {
                                throw new Error('No MIDI clip was created');
                            }
                            throw new Error(`Unexpected conversion outcome: ${result.status}`);
                        },
                        {
                            startMsg: 'Converting audio to MIDI…',
                            successMsg: 'Audio converted to MIDI',
                            successDetails: ['New MIDI clip created from detected onsets'],
                            failMsg: 'Audio-to-MIDI conversion failed',
                        }
                    );
                })}
            >
                Convert to MIDI
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                leadingContent={<span className="text-[var(--color-accent-cyan)]">✦</span>}
                onClick={act(() => {
                    // handleAiDenoiseClip keys the cache on a bufferId (source
                    // lookup + `${id}-denoised` write); the Inspector A/B reads
                    // `${clip.audioBufferId}-denoised` — pass the audioBufferId,
                    // not the clip id, and gate like Detect Tempo/Key above.
                    if (!clip?.audioBufferId) {
                        return;
                    }
                    const audioBufferId = clip.audioBufferId;
                    void runAiActionWithToast(() => handleAiDenoiseClip(audioBufferId, 0.7), {
                        startMsg: 'Denoising audio…',
                        successMsg: 'Audio denoised',
                        successDetails: ['Noise reduction applied to clip'],
                        failMsg: 'Audio denoise failed',
                    });
                })}
            >
                Denoise
            </DawMenuButton>
        </>
    );

    const renderMidiActions = (): ReactElement => (
        <>
            <DawMenuButton role="menuitem" onClick={act(() => toggleInlineEditing(clipId))}>
                {clip?.isInlineEditing ? 'Close Inline Editor' : 'Open Inline Editor'}
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({ type: 'quantizeNotes', payload: { clipId, gridSize: 0.25 } });
                })}
            >
                Quantize (1/16)
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({ type: 'quantizeNotes', payload: { clipId, gridSize: 0.5 } });
                })}
            >
                Quantize (1/8)
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({ type: 'quantizeNoteLengths', payload: { clipId, gridSize: 0.25 } });
                })}
            >
                Quantize Lengths (1/16)
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({ type: 'arpeggiate', payload: { clipId } });
                })}
            >
                Arpeggiate
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({ type: 'invertNotes', payload: { clipId } });
                })}
            >
                Invert Pitch
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({ type: 'retrogradeNotes', payload: { clipId } });
                })}
            >
                Reverse (Retrograde)
            </DawMenuButton>
            <Tooltip open={isMidiExportTooltipOpen} onOpenChange={setIsMidiExportTooltipOpen}>
                {/* Radix appends the open tooltip's id, so the hidden copy is referenced only while closed. */}
                <TooltipTrigger asChild aria-describedby={isMidiExportTooltipOpen ? undefined : midiExportDisclosureId}>
                    <DawMenuButton role="menuitem" onClick={act(() => exportMidiClip(clipId))}>
                        Export as MIDI…
                    </DawMenuButton>
                </TooltipTrigger>
                <TooltipContent side="right">{MIDI_EXPORT_DISCLOSURE}</TooltipContent>
            </Tooltip>
            <span id={midiExportDisclosureId} hidden>
                {MIDI_EXPORT_DISCLOSURE}
            </span>
            <DawMenuSeparator />
            <DawMenuMutedRow tone="strong">
                <span className={MENU_MARGIN_SLOT_CLASS_NAME}>
                    <span className="inline-block size-2.5 rounded-full bg-[var(--color-accent-cyan)]/60" />
                </span>
                AI
            </DawMenuMutedRow>
            <DawMenuButton
                role="menuitem"
                leadingContent={<span className="text-[var(--color-accent-cyan)]">✦</span>}
                onClick={act(() => {
                    void runAiActionWithToast(
                        () => executeAppAction({ type: 'completeMidi', payload: { clipId, bars: 4 } }),
                        {
                            startMsg: 'Generating MIDI continuation…',
                            successMsg: 'MIDI continuation generated',
                            successDetails: ['Added 4 bars of new MIDI content'],
                            failMsg: 'MIDI continuation failed',
                        }
                    );
                })}
            >
                Continue MIDI…
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                leadingContent={<span className="text-[var(--color-accent-cyan)]">✦</span>}
                onClick={act(() => {
                    void runAiActionWithToast(
                        () => executeAppAction({ type: 'variationMidi', payload: { clipId, amount: 0.3 } }),
                        {
                            startMsg: 'Creating MIDI variation…',
                            successMsg: 'MIDI variation created',
                            successDetails: ['Variation applied with 30% divergence'],
                            failMsg: 'MIDI variation failed',
                        }
                    );
                })}
            >
                Generate Variation
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                leadingContent={<span className="text-[var(--color-accent-cyan)]">✦</span>}
                onClick={act(() => {
                    void runAiActionWithToast(
                        () => executeAppAction({ type: 'variationMidi', payload: { clipId, amount: 0.6 } }),
                        {
                            startMsg: 'Regenerating with wilder divergence…',
                            successMsg: 'MIDI re-imagined',
                            successDetails: ['Variation applied with 60% divergence'],
                            failMsg: 'MIDI regeneration failed',
                        }
                    );
                })}
            >
                Regenerate (different style)
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                leadingContent={<span className="text-[var(--color-accent-cyan)]">✦</span>}
                onClick={act(() => {
                    void runAiActionWithToast(
                        () =>
                            executeAppAction({
                                type: 'generateBassline',
                                payload: { clipId, style: 'root-fifth' },
                            }),
                        {
                            startMsg: 'Generating bassline that follows this clip…',
                            successMsg: 'Bassline generated',
                            successDetails: ['New MIDI track with a bassline following this clip'],
                            failMsg: 'Bassline generation failed',
                        }
                    );
                })}
            >
                Generate Bassline from Clip
            </DawMenuButton>
        </>
    );

    return (
        <DawContextMenuSurface
            ref={menuRef}
            onClose={onClose}
            x={x}
            y={y}
            xClampOffset={200}
            yClampOffset={400}
            className="max-h-[80vh] min-w-[180px] overflow-y-auto"
            role="menu"
        >
            {multiSelected ? <DawMenuMutedRow>{selectedIds.length} clips selected</DawMenuMutedRow> : null}

            {isRenaming ? (
                <DawMenuInlineEditor
                    label="Rename Clip"
                    value={newName}
                    onChange={setNewName}
                    onSubmit={() => {
                        const trimmed = newName.trim();
                        if (trimmed) {
                            void executeUserAppAction({
                                type: 'renameClip',
                                payload: { clipId, name: trimmed },
                            });
                        }
                        onClose();
                    }}
                    onCancel={() => setIsRenaming(false)}
                />
            ) : (
                <>
                    <DawMenuButton
                        role="menuitem"
                        onClick={act(() => {
                            selectClip(clipId);
                            setWorkspaceMode('clip');
                        })}
                    >
                        Edit Clip
                    </DawMenuButton>

                    <DawMenuButton
                        role="menuitem"
                        onClick={(event) => {
                            event.stopPropagation();
                            setIsRenaming(true);
                            setNewName(clip?.name ?? '');
                        }}
                    >
                        Rename Clip
                    </DawMenuButton>

                    <DawMenuButton
                        role="menuitem"
                        onClick={act(() => {
                            void executeUserAppAction({
                                type: 'splitClip',
                                payload: { clipId, beat: splitBeat },
                            });
                        })}
                    >
                        Split at Cursor
                    </DawMenuButton>
                    <DawMenuButton role="menuitem" shortcut="⌘D" onClick={act(duplicateSelected)}>
                        Duplicate{multiSelected ? ` (${selectedIds.length})` : ''}
                    </DawMenuButton>
                    {!multiSelected ? (
                        <DawMenuButton
                            role="menuitem"
                            shortcut="⌥D"
                            onClick={act(() => {
                                void executeUserAppAction({
                                    type: 'duplicateClipToNextBar',
                                    payload: { clipId },
                                });
                            })}
                        >
                            Duplicate to Next Bar
                        </DawMenuButton>
                    ) : null}

                    <DawMenuSeparator />

                    <DawMenuButton
                        role="menuitem"
                        shortcut="⌘C"
                        onClick={act(() => {
                            selectClip(clipId);
                            copySelectedClip();
                        })}
                    >
                        Copy
                    </DawMenuButton>
                    <DawMenuButton
                        role="menuitem"
                        shortcut="⌘X"
                        onClick={act(() => {
                            selectClip(clipId);
                            void executeUserAppAction({ type: 'cutClip' });
                        })}
                    >
                        Cut
                    </DawMenuButton>
                    <DawMenuButton
                        role="menuitem"
                        shortcut="⌘V"
                        onClick={act(() => {
                            void executeUserAppAction({ type: 'pasteClip' });
                        })}
                    >
                        Paste
                    </DawMenuButton>

                    <DawMenuSeparator />

                    {isAudio ? renderAudioActions() : null}
                    {isMidi ? renderMidiActions() : null}

                    <DawMenuButton
                        role="menuitem"
                        onClick={act(() => {
                            void executeUserAppAction({
                                type: 'muteClip',
                                payload: { clipId, muted: !isMuted },
                            });
                        })}
                    >
                        {isMuted ? 'Unmute Clip' : 'Mute Clip'}
                    </DawMenuButton>
                    <DawMenuButton
                        role="menuitem"
                        onClick={act(() => {
                            void executeUserAppAction({
                                type: 'lockClip',
                                payload: { clipId, locked: !isLocked },
                            });
                        })}
                    >
                        {isLocked ? 'Unlock Clip' : 'Lock Clip'}
                    </DawMenuButton>

                    <DawMenuSeparator />

                    <DawMenuMutedRow>Color</DawMenuMutedRow>
                    <div className="pl-[26px] pr-2 pt-1 pb-1.5">
                        <DawSwatchRow colors={CLIP_SWATCHES} value={readClipColor(clip)} onChange={setClipColor} />
                    </div>

                    <DawMenuSeparator />

                    <DawMenuButton role="menuitem" tone="danger" shortcut="⌫" onClick={act(deleteSelected)}>
                        Delete{multiSelected ? ` (${selectedIds.length})` : ''}
                    </DawMenuButton>
                </>
            )}
        </DawContextMenuSurface>
    );
};
