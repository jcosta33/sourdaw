import { type ReactElement, useEffect, useRef } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';

import { type Track, type TrackKind } from '../../../../models/TrackViewTypes';

const KIND_LABELS: Record<TrackKind, string> = {
    audio: 'Audio',
    midi: 'MIDI',
    bus: 'Bus',
    master: 'Master',
    folder: 'Folder',
    vca: 'VCA',
};

/** A strip's kind, followed by the name of its VCA group if it is in one. */
export function describeStripKind(track: Track, tracks: readonly Track[]): string {
    const group = tracks.find((candidate) => candidate.id === track.vcaGroupId);
    return group ? `${KIND_LABELS[track.kind]}, ${group.name}` : KIND_LABELS[track.kind];
}

type ChannelStripNameProps = {
    name: string;
    title: string;
    rename: (name: string) => void;
    isRenaming: boolean;
    setIsRenaming: (renaming: boolean) => void;
};

export const ChannelStripName = ({
    name,
    title,
    rename,
    isRenaming,
    setIsRenaming,
}: ChannelStripNameProps): ReactElement => {
    const nameRef = useRef<HTMLDivElement>(null);
    const renameRef = useRef<HTMLInputElement>(null);
    const endedByKeyRef = useRef(false);
    // A key that ends the rename hands the focus back to the strip: left on the page, the next
    // Delete would take the selected clips. It moves once the field is gone, whose blur would
    // otherwise save the name that Escape discards.
    useEffect(() => {
        if (isRenaming) {
            renameRef.current?.focus();
            renameRef.current?.select();
            return;
        }
        if (endedByKeyRef.current) {
            endedByKeyRef.current = false;
            nameRef.current?.closest<HTMLElement>('[role="row"]')?.focus();
        }
    }, [isRenaming]);
    const commitRename = (next: string): void => {
        rename(next);
        setIsRenaming(false);
    };
    // The bottom padding keeps descenders inside the line-clamp box; the negative margin keeps the layout unchanged.
    return (
        <div ref={nameRef} className="mixer-strip-name grid h-[29px] w-full shrink-0 place-items-center pt-[3px]">
            {isRenaming ? (
                <DawCompactInput
                    ref={renameRef}
                    defaultValue={name}
                    size="micro"
                    align="center"
                    className="w-full px-1 text-[11px]"
                    onBlur={(event) => commitRename(event.currentTarget.value)}
                    onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) {
                            return;
                        }
                        if (event.key === 'Enter') {
                            endedByKeyRef.current = true;
                            commitRename(event.currentTarget.value);
                        }
                        if (event.key === 'Escape') {
                            endedByKeyRef.current = true;
                            setIsRenaming(false);
                        }
                    }}
                />
            ) : (
                <span
                    className="-mb-0.5 line-clamp-2 w-full cursor-text break-words pb-0.5 text-center text-[11px] leading-3 text-text-primary"
                    onDoubleClick={() => setIsRenaming(true)}
                    title={title}
                >
                    {name}
                </span>
            )}
        </div>
    );
};
