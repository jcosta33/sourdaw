import { type ReactElement, type MouseEvent, type ReactNode, useState, useRef, useEffect } from 'react';

import { Check } from 'lucide-react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuInlineEditor } from '#/components/daw/DawMenuInlineEditor';
import { DawMenuButton, DawMenuMutedRow, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { DawSwatchButton } from '#/components/daw/DawSwatchButton';
import { Grid } from '#/components/layout';
import { hostsPadOutputs } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction, isAppActionCommittedError } from '#/modules/Command/useCases';
import { arrangementStore } from '#/modules/Project/stores';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { cn } from '#/utils/Styles/cn';
import { TRACK_COLOR_PRESETS } from '#/utils/UI/colorPresets';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { type Track, type InputMonitoring } from '../../models/Track';
import { getTrackEligibility, shouldCreateLiveTrackStrip } from '../../stores/trackEligibility';
import { bounceTrack, type BounceOptions } from '../../useCases/freezeBounce/bounceTrack';
import { cancelFreezeTrack } from '../../useCases/freezeBounce/cancelFreezeTrack';
import { getTrackStoreState } from '../../useCases/getTrackStoreState';
import { importAudioClipToTrack } from '../../useCases/importAudioClipToTrack';
import { importMidiFile } from '../../useCases/importMidiFile';
import { saveTrackAsTemplate } from '../../useCases/saveTrackAsTemplate';
import { setInputMonitoring } from '../../useCases/setTrackGainPan/setInputMonitoring';
import { setTrackInput } from '../../useCases/setTrackInput';
import { soloTrack } from '../../useCases/toggleTrackState/soloTrack';
import { toggleVariationLanes } from '../../useCases/toggleTrackState/toggleVariationLanes';
import { useAudioInputDevices } from '../hooks/useAudioInputDevices';
import { useTrackMuteToggle } from '../hooks/useTrackMuteToggle';
import { useTracks } from '../hooks/useTracks';

import { BounceOptionsDialog } from './BounceOptionsDialog';
import { focusTrackRow } from './TrackHeader/openTrackMenu';

const INPUT_MON_OPTIONS: { value: InputMonitoring; label: string }[] = [
    { value: 'auto', label: 'Auto' },
    { value: 'on', label: 'On' },
    { value: 'off', label: 'Off' },
];

/** An item with `checked` switches something on and off, and keeps one name while it does. */
type MenuItem = { label: string; action: () => void; destructive?: boolean; testId?: string; checked?: boolean };

function getSwitchProps({ checked }: MenuItem) {
    if (checked === undefined) {
        return { role: 'menuitem' };
    }
    return {
        role: 'menuitemcheckbox',
        'aria-checked': checked,
        trailingContent: checked ? <Check className="size-3" aria-hidden="true" /> : undefined,
    };
}

const TRACK_KIND_NAME: Record<Track['kind'], string> = {
    audio: 'Audio track',
    midi: 'MIDI track',
    bus: 'Bus track',
    master: 'Master track',
    folder: 'Folder',
    vca: 'VCA',
};

function getVariationLanesItems(track: Track, close: () => void): MenuItem[] {
    // A variation lane holds clips, so a VCA, which takes none, has none. A folder's row draws no lanes.
    if (track.kind === 'folder' || !getTrackEligibility(track.kind).acceptsClipAdd) {
        return [];
    }
    return [
        {
            label: 'Variation Lanes',
            checked: track.showVariationLanes === true,
            action: () => {
                toggleVariationLanes(track.id);
                close();
            },
        },
    ];
}

/** A folder with no live strip has nothing to mute, but one already muted can still be unmuted. */
function getMuteItems(track: Track, toggleMute: () => Promise<void>, close: () => void): MenuItem[] {
    if (track.kind === 'folder' && !track.muted && !shouldCreateLiveTrackStrip(track, hostsPadOutputs)) {
        return [];
    }
    return [
        {
            label: 'Mute',
            checked: track.muted,
            action: () => {
                void toggleMute();
                close();
            },
        },
    ];
}

/** A folder's row has no Solo. */
function getSoloItems(track: Track, close: () => void): MenuItem[] {
    if (track.kind === 'folder') {
        return [];
    }
    return [
        {
            label: 'Solo',
            checked: track.soloed,
            action: () => {
                soloTrack(track.id, !track.soloed);
                close();
            },
        },
    ];
}

function getHideTrackItem(track: Track, close: () => void): { label: string; action: () => void } {
    return {
        label: track.hidden ? 'Show Track' : 'Hide Track',
        action: () => {
            void executeUserAppAction({
                type: 'hideTrack',
                payload: { trackId: track.id, hidden: !track.hidden },
            });
            close();
        },
    };
}

function getDisableTrackItems(track: Track, close: () => void): MenuItem[] {
    if (track.kind === 'master' && !track.disabled) {
        return [];
    }
    return [
        {
            label: track.disabled ? 'Enable Track' : 'Disable Track',
            action: () => {
                void executeUserAppAction({
                    type: 'disableTrack',
                    payload: { trackId: track.id, disabled: !track.disabled },
                });
                close();
            },
        },
    ];
}

type TrackContextMenuProps = {
    track: Track;
    children: ReactNode;
};

type MenuPosition = { x: number; y: number } | null;

export const TrackContextMenu = ({ track, children }: TrackContextMenuProps): ReactElement => {
    const { tracks } = useTracks();
    const hasSoloedTracks = tracks.some((t) => t.soloed);
    const [position, setPosition] = useState<MenuPosition>(null);
    const [renaming, setRenaming] = useState(false);
    const [renameValue, setRenameValue] = useState('');
    const [showBounceDialog, setShowBounceDialog] = useState(false);
    const [showColorPicker, setShowColorPicker] = useState(false);
    const [showInputMon, setShowInputMon] = useState(false);
    const [showAudioInputs, setShowAudioInputs] = useState(false);
    const inputDevices = useAudioInputDevices(showAudioInputs);
    const toggleMute = useTrackMuteToggle(track.id, track.muted);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const midiInputRef = useRef<HTMLInputElement>(null);
    const audioImportAuthorityRef = useRef<ReturnType<typeof captureProjectTransitionAuthority> | null>(null);
    const midiImportAuthorityRef = useRef<ReturnType<typeof captureProjectTransitionAuthority> | null>(null);

    const menuRef = useRef<HTMLDivElement>(null);

    const handleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
        event.preventDefault();

        // A menu key or Shift+F10 names no pointer. A press inside the open menu leaves focus in it.
        const byPointer = 'pointerType' in event.nativeEvent && Boolean(event.nativeEvent.pointerType);
        if (byPointer && menuRef.current === null) {
            focusTrackRow(event.currentTarget);
        }

        setPosition({ x: event.clientX, y: event.clientY });
    };

    const close = () => {
        setPosition(null);
        setRenaming(false);
        setShowColorPicker(false);
        setShowInputMon(false);
        setShowAudioInputs(false);
    };

    useContextMenuDismiss(menuRef, close);

    // Opening a sub-view removes the item that held focus; the menu takes it back, so the keyboard
    // stays inside it.
    useEffect(() => {
        if (showColorPicker || showInputMon || showAudioInputs) {
            menuRef.current?.focus();
        }
    }, [showColorPicker, showInputMon, showAudioInputs]);

    // Only a loaded list can say the stored device is not on this machine.
    const inputChoices: { id: string | null; label: string }[] = [
        { id: null, label: 'Default' },
        ...(inputDevices ?? []),
    ];
    if (inputDevices !== null && !inputChoices.some((choice) => choice.id === track.inputId)) {
        inputChoices.push({ id: track.inputId, label: 'Unavailable device' });
    }

    const handleDuplicate = () => {
        void executeUserAppAction({
            type: 'duplicateTrack',
            payload: { trackId: track.id },
        });
        close();
    };

    const handleRenameStart = () => {
        setRenameValue(track.name);
        setRenaming(true);
    };

    const handleRenameCommit = () => {
        if (renameValue.trim()) {
            void executeUserAppAction({
                type: 'renameTrack',
                payload: { trackId: track.id, name: renameValue.trim() },
            });
        }
        close();
    };

    const handleImportAudio = async (file: File, shouldContinue: () => boolean) => {
        await importAudioClipToTrack(track.id, file, { shouldContinue });
        close();
    };

    const handleBounceConfirm = (options: BounceOptions) => {
        void bounceTrack(track.id, options);
    };

    const handleFlatten = () => {
        close();
        const projectAuthority = captureProjectTransitionAuthority();
        const arrangementId = arrangementStore.value?.activeArrangementId;
        const trackId = track.id;
        const { frozenBufferId, freezeId, renderedAt } = track.freezeState;
        if (!frozenBufferId) {
            notifyUser('This frozen take is unavailable. Freeze the track again before flattening.', 'warning');
            return;
        }

        void (async () => {
            const confirmed = await confirmUser({
                title: `Flatten "${track.name}"?`,
                message:
                    'Flatten replaces the editable clips and devices with one rendered audio clip. Undo before leaving this project if you want the originals back.',
                confirmLabel: 'Flatten',
                cancelLabel: 'Cancel',
                variant: 'danger',
            });
            if (!confirmed) {
                return;
            }

            const admission = { declined: false };
            await executeUserAppAction(
                { type: 'flattenTrack', payload: { trackId } },
                {
                    shouldExecute: () => {
                        const current = getTrackStoreState()?.tracks.find((candidate) => candidate.id === trackId);
                        const allowed =
                            projectAuthority.isCurrent() &&
                            arrangementId !== undefined &&
                            arrangementStore.value?.activeArrangementId === arrangementId &&
                            current?.frozen === true &&
                            current.freezeState.status === 'frozen' &&
                            current.freezeState.frozenBufferId === frozenBufferId &&
                            current.freezeState.freezeId === freezeId &&
                            current.freezeState.renderedAt === renderedAt;
                        if (!allowed) {
                            admission.declined = true;
                        }
                        return allowed;
                    },
                }
            );
            if (admission.declined) {
                notifyUser(
                    'The frozen track changed. Flatten was cancelled; check the track and try again.',
                    'warning'
                );
            }
        })().catch((error: unknown) => {
            if (isAppActionCommittedError(error)) {
                notifyUser(
                    'Flatten changed the project, but follow-up processing failed. Check the project before continuing.',
                    'error'
                );
                return;
            }
            notifyUser('Flatten could not finish. Check the track before trying again.', 'error');
        });
    };

    const isFreezing = track.freezeState.status === 'freezing';
    let freezeLabel = 'Freeze';
    if (isFreezing) {
        freezeLabel = 'Cancel Freeze';
    } else if (track.freezeState.status === 'stale') {
        freezeLabel = 'Update Freeze';
    } else if (track.frozen) {
        freezeLabel = 'Unfreeze';
    }

    const actions: (MenuItem | { label: '---' })[] = [
        {
            label: 'Add Clip',
            action: () => {
                // The undoable `addClip` action, not the bare use case: the use
                // case captures no inverse (issue #3696), so a menu-created
                // clip left no history. The handler's discard inverse removes
                // precisely the created clip and redo restores its id.
                void executeUserAppAction({
                    type: 'addClip',
                    payload: {
                        trackId: track.id,
                        startBeat: 0,
                        endBeat: 16,
                        name: `Clip ${Date.now() % 1000}`,
                        type: track.kind === 'midi' ? 'midi' : 'audio',
                    },
                });
                close();
            },
        },
        {
            label: 'Import Audio...',
            action: () => {
                audioImportAuthorityRef.current = captureProjectTransitionAuthority();
                fileInputRef.current?.click();
            },
        },
        {
            label: 'Import MIDI...',
            action: () => {
                midiImportAuthorityRef.current = captureProjectTransitionAuthority();
                midiInputRef.current?.click();
            },
        },
        { label: 'Duplicate Track', action: handleDuplicate },
        { label: 'Rename', action: handleRenameStart },
        { label: 'Track Color...', action: () => setShowColorPicker(true) },
        { label: '---' },
        {
            label: track.armed ? 'Disarm' : 'Arm for Recording',
            action: () => {
                void executeUserAppAction({
                    type: 'armTrack',
                    payload: { trackId: track.id, armed: !track.armed },
                });
                close();
            },
        },
        ...getMuteItems(track, toggleMute, close),
        ...getSoloItems(track, close),
        {
            label: track.soloSafe ? 'Disable Solo Safe' : 'Solo Safe',
            action: () => {
                void executeUserAppAction({
                    type: 'toggleSoloSafe',
                    payload: { trackId: track.id },
                });
                close();
            },
        },
        ...(hasSoloedTracks
            ? [
                  {
                      label: 'Clear All Solos',
                      action: () => {
                          void executeUserAppAction({ type: 'clearSolos' });
                          close();
                      },
                  },
              ]
            : []),
        getHideTrackItem(track, close),
        ...getDisableTrackItems(track, close),
        ...(track.kind === 'audio' || track.kind === 'midi'
            ? [
                  {
                      label: `Input Monitor: ${track.inputMonitoring.charAt(0).toUpperCase() + track.inputMonitoring.slice(1)}`,
                      action: () => setShowInputMon(true),
                  },
              ]
            : []),
        ...(track.kind === 'audio' ? [{ label: 'Audio Input…', action: () => setShowAudioInputs(true) }] : []),
        ...getVariationLanesItems(track, close),
        {
            label: freezeLabel,
            action: () => {
                if (isFreezing) {
                    // A refresh keeps the old render frozen while it runs; unfreezing would not stop it.
                    cancelFreezeTrack(track.id);
                } else if (track.frozen && track.freezeState.status !== 'stale') {
                    void executeUserAppAction({
                        type: 'unfreezeTrack',
                        payload: { trackId: track.id },
                    });
                } else {
                    void executeUserAppAction({
                        type: 'freezeTrack',
                        payload: { trackId: track.id },
                    });
                }
                close();
            },
            testId: 'track-freeze-item',
        },
        ...(track.frozen
            ? [
                  {
                      label: 'Flatten Track',
                      action: handleFlatten,
                      testId: 'track-flatten-item',
                  },
              ]
            : []),
        {
            label: 'Bounce...',
            action: () => {
                setShowBounceDialog(true);
                close();
            },
        },
        { label: '---' },
        {
            label: 'Save as Template',
            action: () => {
                void saveTrackAsTemplate(track.id, track.name);
                close();
            },
        },
        { label: '---' },
        {
            label: 'Delete Track',
            action: () => {
                close();
                void (async () => {
                    const ok = await confirmUser({
                        title: `Delete "${track.name}"?`,
                        message: 'The track, its clips and its devices are removed. Undo restores them.',
                        confirmLabel: 'Delete',
                        variant: 'danger',
                    });
                    if (ok) {
                        // `removeTrack` (the use case) captures nothing, so the
                        // menu's delete used to be unrecoverable while the same
                        // delete issued as an action stayed undoable. The
                        // `removeTrack` handler snapshots clips, devices,
                        // routing, automation lanes, MIDI and takes for its
                        // `restoreTrack` inverse — route through it.
                        void executeUserAppAction({ type: 'removeTrack', payload: { trackId: track.id } });
                    }
                })();
            },
            destructive: true,
        },
    ];

    let menuInnerContent;
    if (renaming) {
        menuInnerContent = (
            <DawMenuInlineEditor
                label="Rename Track"
                value={renameValue}
                onChange={setRenameValue}
                onSubmit={handleRenameCommit}
                onCancel={close}
            />
        );
    } else if (showColorPicker) {
        menuInnerContent = (
            <div className="p-2">
                <DawMenuMutedRow className="mb-1.5 px-0 py-0">Track Color</DawMenuMutedRow>
                <Grid cols={5} gap={1}>
                    {TRACK_COLOR_PRESETS.map((color) => (
                        <DawSwatchButton
                            key={color}
                            color={color}
                            active={track.color === color}
                            className={cn('size-5 transition-transform hover:scale-110')}
                            onClick={() => {
                                void executeUserAppAction({
                                    type: 'setTrackColor',
                                    payload: { trackId: track.id, color },
                                });
                                close();
                            }}
                            aria-label={`Set color`}
                        />
                    ))}
                </Grid>
            </div>
        );
    } else if (showInputMon) {
        menuInnerContent = (
            <div className="p-1">
                <DawMenuMutedRow className="mb-1 px-2 py-0">Input Monitoring</DawMenuMutedRow>
                {INPUT_MON_OPTIONS.map((opt) => (
                    <DawMenuButton
                        key={opt.value}
                        role="menuitem"
                        className={cn(track.inputMonitoring === opt.value && 'bg-accent/50')}
                        active={track.inputMonitoring === opt.value}
                        onClick={() => {
                            setInputMonitoring(track.id, opt.value);
                            close();
                        }}
                    >
                        {opt.label}
                    </DawMenuButton>
                ))}
            </div>
        );
    } else if (showAudioInputs) {
        menuInnerContent = (
            <div className="p-1">
                <DawMenuMutedRow className="mb-1 px-2 py-0">Audio Input</DawMenuMutedRow>
                {inputChoices.map((device) => (
                    <DawMenuButton
                        key={device.id ?? ''}
                        role="menuitemradio"
                        aria-checked={track.inputId === device.id}
                        active={track.inputId === device.id}
                        onClick={() => {
                            setTrackInput(track.id, device.id);
                            close();
                        }}
                    >
                        {device.label}
                    </DawMenuButton>
                ))}
            </div>
        );
    } else {
        menuInnerContent = (
            <>
                <DawMenuMutedRow className="truncate px-2">
                    {track.name} · {TRACK_KIND_NAME[track.kind]}
                </DawMenuMutedRow>
                {actions.map((item, index) =>
                    item.label === '---' ? (
                        <DawMenuSeparator key={index} />
                    ) : (
                        <DawMenuButton
                            key={index}
                            {...getSwitchProps(item as MenuItem)}
                            tone={'destructive' in item && item.destructive ? 'danger' : 'default'}
                            onClick={(item as MenuItem).action}
                            data-testid={(item as MenuItem).testId}
                        >
                            {item.label}
                        </DawMenuButton>
                    )
                )}
            </>
        );
    }

    let contextMenuContent = null;
    if (position) {
        contextMenuContent = (
            <DawContextMenuSurface
                ref={menuRef}
                x={position.x}
                y={position.y}
                xClampOffset={220}
                yClampOffset={300}
                backdrop
                onClose={close}
                className="min-w-[200px] animate-in fade-in zoom-in-95"
                role="menu"
            >
                {menuInnerContent}
            </DawContextMenuSurface>
        );
    }

    return (
        <div onContextMenu={handleContextMenu}>
            <input
                ref={fileInputRef}
                type="file"
                accept="audio/*"
                className="hidden"
                onChange={(event) => {
                    const file = event.target.files?.[0];
                    const authority = audioImportAuthorityRef.current;
                    audioImportAuthorityRef.current = null;
                    if (file && authority?.isCurrent()) {
                        void handleImportAudio(file, authority.isCurrent);
                    }
                    event.target.value = '';
                }}
            />
            <input
                ref={midiInputRef}
                type="file"
                accept=".mid,.midi"
                className="hidden"
                onChange={(event) => {
                    const file = event.target.files?.[0];
                    const authority = midiImportAuthorityRef.current;
                    midiImportAuthorityRef.current = null;
                    if (file && authority?.isCurrent()) {
                        void importMidiFile(file, { shouldContinue: authority.isCurrent });
                    }
                    event.target.value = '';
                    close();
                }}
            />
            {children}
            <BounceOptionsDialog
                track={track}
                open={showBounceDialog}
                onOpenChange={setShowBounceDialog}
                onConfirm={handleBounceConfirm}
            />
            {contextMenuContent}
        </div>
    );
};
