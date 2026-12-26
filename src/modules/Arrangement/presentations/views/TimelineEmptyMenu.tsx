import { type ReactElement, useRef } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton, DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { DawSwatchButton } from '#/components/daw/DawSwatchButton';
import { Row } from '#/components/layout';
import { useStore } from '#/infra/store/useStore';
import { decodeAudioFile, discardDecodedAudioFile, openCachedAudioBufferHold } from '#/modules/AudioEngine/useCases';
import { executeAppActionBatch, executeUserAppAction } from '#/modules/Command/useCases';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';
import { DEFAULT_TEMPO_BPM, transportStore } from '#/modules/Transport/stores';
import { AUDIO_ACCEPT_ATTRIBUTE } from '#/utils/audioFileExtensions';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { MARKER_COLOR_PRESETS } from '../../models/ColorPalette';
import { createTrack } from '../../models/Track';
import { defaultMarkerStoreState, markerStore } from '../../stores/markerStore';
import { trackStore } from '../../stores/trackStore';
import { importMidiFile } from '../../useCases/importMidiFile';

// ── Nearby marker color sub-menu ────────────────────────────────────

type NearbyMarkerColorMenuProps = {
    beat: number;
    onClose: () => void;
};

const NearbyMarkerColorMenu = ({ beat, onClose }: NearbyMarkerColorMenuProps): ReactElement | null => {
    // §211.1 — useStore subscription so the menu re-renders when markers
    // change (rename, add, remove) while the menu is open.
    const markerState = useStore(markerStore, defaultMarkerStoreState);
    const nearby = markerState.markers.filter((message) => Math.abs(message.beat - beat) <= 2);
    if (nearby.length === 0) {
        return null;
    }

    const act = (fn: () => void) => () => {
        fn();
        onClose();
    };

    return (
        <>
            {nearby.map((marker) => (
                <div key={marker.id}>
                    <DawMenuSeparator className="border-border/50" />
                    <DawMenuMutedRow>Marker: {marker.name}</DawMenuMutedRow>
                    <Row align="stretch" gap={1} className="px-3 pt-1 pb-1.5">
                        {MARKER_COLOR_PRESETS.map((context) => (
                            <DawSwatchButton
                                key={context}
                                color={context}
                                active={context === marker.color}
                                className="size-4"
                                onClick={act(() => {
                                    void executeUserAppAction({
                                        type: 'setMarkerColor',
                                        payload: { markerId: marker.id, color: context },
                                    });
                                })}
                                aria-label="Set marker color"
                            />
                        ))}
                    </Row>
                    <DawMenuButton
                        tone="danger"
                        role="menuitem"
                        onClick={act(() => {
                            void executeUserAppAction({ type: 'removeMarker', payload: { markerId: marker.id } });
                        })}
                    >
                        Remove Marker
                    </DawMenuButton>
                </div>
            ))}
        </>
    );
};

// ── TimelineEmptyMenu ─────────────────────────────────────────────────

type TimelineEmptyMenuProps = {
    x: number;
    y: number;
    trackId: string | null;
    beat: number;
    onClose: () => void;
};

export const TimelineEmptyMenu = ({ x, y, trackId, beat, onClose }: TimelineEmptyMenuProps): ReactElement => {
    const menuRef = useRef<HTMLDivElement>(null);
    useContextMenuDismiss(menuRef, onClose);

    const act = (fn: () => void) => () => {
        fn();
        onClose();
    };

    const handleImportAudio = () => {
        const authority = captureProjectTransitionAuthority();
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = AUDIO_ACCEPT_ATTRIBUTE;
        input.onchange = async () => {
            const file = input.files?.[0];
            if (!file || !authority.isCurrent()) {
                return;
            }
            let decodedBufferId: string | undefined;
            const hold = openCachedAudioBufferHold();
            try {
                const result = await decodeAudioFile(file, hold);
                decodedBufferId = result.id;
                if (!authority.isCurrent()) {
                    discardDecodedAudioFile(result.id);
                    return;
                }
                const name = file.name.replace(/\.[^.]+$/, '');
                const durationBeats = Math.ceil(
                    (result.buffer.duration / 60) * (transportStore.value?.tempo ?? DEFAULT_TEMPO_BPM)
                );
                // The import lands as the registered creation actions so it
                // enters undo history (#4618): the batch keeps a track created
                // solely for the clip in the same single undo step, and a
                // refused or thrown write falls through to the release below
                // instead of leaking the decoded buffer.
                const newTrack = trackId ? undefined : createTrack({ name, kind: 'audio' });
                const targetTrackId = trackId ?? newTrack?.id ?? '';
                type ImportBatchAction = Parameters<typeof executeAppActionBatch>[0][number];
                const actions: ImportBatchAction[] = [];
                if (newTrack) {
                    actions.push({
                        type: 'addTrack',
                        payload: {
                            id: newTrack.id,
                            name: newTrack.name,
                            kind: newTrack.kind,
                            color: newTrack.color,
                            initialAlternativeId: newTrack.activeAlternativeId,
                        },
                    });
                }
                actions.push({
                    type: 'addClip',
                    payload: {
                        trackId: targetTrackId,
                        startBeat: beat,
                        endBeat: beat + durationBeats,
                        name,
                        audioBufferId: result.id,
                    },
                });
                const batchResult = await executeAppActionBatch(actions, {
                    groupId: `import-audio-${crypto.randomUUID()}`,
                    groupLabel: `Import audio: ${name}`,
                    source: 'manual',
                    requireCompensation: true,
                    shouldExecute: () => authority.isCurrent(),
                });
                const retainedImport =
                    batchResult.status === 'committed' ||
                    batchResult.status === 'committed-with-warning' ||
                    batchResult.status === 'ambiguous';
                if (!retainedImport) {
                    discardDecodedAudioFile(result.id);
                }
            } catch {
                if (decodedBufferId) {
                    discardDecodedAudioFile(decodedBufferId);
                }
                if (authority.isCurrent()) {
                    notifyUser(`Failed to import "${file.name}" — unsupported format or corrupt file`, 'error');
                }
            } finally {
                hold.release();
            }
        };
        input.click();
        onClose();
    };

    const handleImportMidi = () => {
        const authority = captureProjectTransitionAuthority();
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.mid,.midi';
        input.onchange = async () => {
            const file = input.files?.[0];
            if (file && authority.isCurrent()) {
                await importMidiFile(file, { shouldContinue: authority.isCurrent });
            }
        };
        input.click();
        onClose();
    };

    return (
        <DawContextMenuSurface
            ref={menuRef}
            onClose={onClose}
            x={x}
            y={y}
            xClampOffset={200}
            yClampOffset={400}
            className="min-w-[180px]"
            role="menu"
        >
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({ type: 'addTrack', payload: { kind: 'audio' } });
                })}
            >
                Add Audio Track
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({ type: 'addTrack', payload: { kind: 'midi' } });
                })}
            >
                Add MIDI Track
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({ type: 'createBus', payload: { name: 'Bus' } });
                })}
            >
                Add Bus Track
            </DawMenuButton>
            <DawMenuSeparator className="border-border/50" />
            {trackId ? (
                <DawMenuButton
                    role="menuitem"
                    onClick={act(() => {
                        const track = trackStore.value?.tracks.find((time) => time.id === trackId);
                        const clipType = track?.kind === 'midi' ? 'midi' : 'audio';
                        void executeUserAppAction({
                            type: 'addClip',
                            payload: {
                                trackId,
                                startBeat: beat,
                                endBeat: beat + 4,
                                name: `New ${clipType} clip`,
                                type: clipType,
                            },
                        });
                    })}
                >
                    Add Clip Here
                </DawMenuButton>
            ) : null}
            <DawMenuButton
                role="menuitem"
                shortcut="⌘V"
                onClick={act(() => {
                    void executeUserAppAction({ type: 'pasteClip' });
                })}
            >
                Paste
            </DawMenuButton>
            <DawMenuSeparator className="border-border/50" />
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({ type: 'addMarker', payload: { beat, name: `Marker at ${beat}` } });
                })}
            >
                Add Marker Here
            </DawMenuButton>
            <NearbyMarkerColorMenu beat={beat} onClose={onClose} />
            <DawMenuSeparator className="border-border/50" />
            <DawMenuMutedRow className="flex items-center gap-1 font-medium text-muted-foreground/70">
                <span className="inline-block size-2.5 rounded-full bg-[var(--color-accent-lavender)]/60" />
                AI Generate
            </DawMenuMutedRow>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({
                        type: 'generateDrumPattern',
                        payload: { style: 'rock', bars: 4, trackId: trackId ?? undefined, startBeat: beat },
                    });
                })}
            >
                <span className="text-[var(--color-accent-lavender)] mr-1.5">✦</span>
                Generate Drum Pattern
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({
                        type: 'generateChordProgression',
                        payload: {
                            style: 'pop',
                            key: 0,
                            scale: 'major',
                            bars: 4,
                            trackId: trackId ?? undefined,
                            startBeat: beat,
                        },
                    });
                })}
            >
                <span className="text-[var(--color-accent-lavender)] mr-1.5">✦</span>
                Generate Chord Progression
            </DawMenuButton>
            <DawMenuButton
                role="menuitem"
                onClick={act(() => {
                    void executeUserAppAction({
                        type: 'generateMelody',
                        payload: {
                            style: 'simple',
                            key: 0,
                            scale: 'major',
                            bars: 4,
                            trackId: trackId ?? undefined,
                            startBeat: beat,
                        },
                    });
                })}
            >
                <span className="text-[var(--color-accent-lavender)] mr-1.5">✦</span>
                Generate Melody
            </DawMenuButton>
            <DawMenuSeparator className="border-border/50" />
            <DawMenuButton role="menuitem" onClick={handleImportAudio}>
                Import Audio…
            </DawMenuButton>
            <DawMenuButton role="menuitem" onClick={handleImportMidi}>
                Import MIDI…
            </DawMenuButton>
        </DawContextMenuSurface>
    );
};
