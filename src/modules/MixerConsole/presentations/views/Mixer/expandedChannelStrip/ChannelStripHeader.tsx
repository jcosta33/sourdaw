import { type ReactElement, useEffect, useRef } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawMicroBadge } from '#/components/daw/DawMicroBadge';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../../../models/TrackViewTypes';
import { HiddenChannelBadge } from '../HiddenChannelBadge';

type ChannelStripHeaderProps = {
    track: Track;
    rename: (name: string) => void;
    isRenaming: boolean;
    setIsRenaming: (renaming: boolean) => void;
};

export const ChannelStripHeader = ({
    track,
    rename,
    isRenaming,
    setIsRenaming,
}: ChannelStripHeaderProps): ReactElement => {
    const renameRef = useRef<HTMLInputElement>(null);
    useEffect(() => {
        if (isRenaming) {
            renameRef.current?.focus();
            renameRef.current?.select();
        }
    }, [isRenaming]);
    const commitRename = (name: string): void => {
        rename(name);
        setIsRenaming(false);
    };
    return (
        <>
            {/* Color bar */}
            <div className="h-1.5 w-full rounded-t-sm -mt-2 mb-1" style={{ backgroundColor: track.color }} />
            {/* Track name */}
            {isRenaming ? (
                <DawCompactInput
                    ref={renameRef}
                    defaultValue={track.name}
                    size="micro"
                    align="center"
                    monospace
                    className="w-full px-1 text-[9px]"
                    onBlur={(event) => commitRename(event.currentTarget.value)}
                    onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) {
                            return;
                        }
                        if (event.key === 'Enter') {
                            commitRename(event.currentTarget.value);
                        }
                        if (event.key === 'Escape') {
                            setIsRenaming(false);
                        }
                    }}
                />
            ) : (
                <span
                    className="w-full truncate text-center text-[10px] font-medium text-card-foreground cursor-text"
                    onDoubleClick={() => setIsRenaming(true)}
                    title={track.name}
                >
                    {track.name}
                </span>
            )}
            <span className={cn('text-[10px] text-muted-foreground', track.kind !== 'vca' && 'capitalize')}>
                {track.kind === 'vca' ? 'VCA' : track.kind}
            </span>
            <HiddenChannelBadge hidden={track.hidden} trackId={track.id} />
            {track.kind !== 'vca' && track.vcaGroupId ? (
                <DawMicroBadge tone="cyan" rounded="full" className="font-mono">
                    VCA
                </DawMicroBadge>
            ) : null}
        </>
    );
};
