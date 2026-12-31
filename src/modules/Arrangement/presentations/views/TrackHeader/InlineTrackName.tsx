import { type ReactElement, useState, useRef, useEffect } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { cn } from '#/utils/Styles/cn';

import { type Track } from '../../../models/Track';

import { focusTrackRow } from './openTrackMenu';

type InlineTrackNameProps = {
    track: Track;
};

const ROW_BRIGHTEN_CLASS_NAMES = [
    'not-in-data-touch-pointer:group-hover/track-row:text-text-primary',
    'group-data-selected/track-row:text-text-primary',
];

export const InlineTrackName = ({ track }: InlineTrackNameProps): ReactElement => {
    const [editing, setEditing] = useState(false);
    const [value, setValue] = useState(track.name);
    const inputRef = useRef<HTMLInputElement>(null);
    const skipBlurCommitRef = useRef(false);

    useEffect(() => {
        if (editing) {
            inputRef.current?.select();
        }
    }, [editing]);

    const commit = () => {
        const trimmed = value.trim();
        if (trimmed && trimmed !== track.name) {
            void executeUserAppAction({ type: 'renameTrack', payload: { trackId: track.id, name: trimmed } });
        }
        setEditing(false);
    };

    const cancel = () => {
        setValue(track.name);
        setEditing(false);
    };

    if (editing) {
        return (
            <DawCompactInput
                ref={inputRef}
                value={value}
                onChange={(event) => setValue(event.target.value)}
                onBlur={() => {
                    if (!skipBlurCommitRef.current) {
                        commit();
                    }
                }}
                onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) {
                        event.stopPropagation();
                        return;
                    }
                    if (event.key === 'Enter') {
                        event.preventDefault();
                        event.stopPropagation();
                        skipBlurCommitRef.current = true;
                        focusTrackRow(event.currentTarget);
                        commit();
                    }
                    if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        skipBlurCommitRef.current = true;
                        focusTrackRow(event.currentTarget);
                        cancel();
                    }
                }}
                onClick={(event) => event.stopPropagation()}
                size="micro"
                className="flex-1 min-w-0 truncate bg-transparent px-0.5 text-[13px] font-[450] text-text-primary"
                aria-label={`Rename track ${track.name}`}
                autoFocus
            />
        );
    }

    return (
        <span
            className={cn(
                'min-w-0 flex-1 truncate text-[13px] font-[450] text-text-name',
                !track.disabled && ROW_BRIGHTEN_CLASS_NAMES,
                track.hidden && 'text-text-primary',
                track.disabled && 'text-label-unavailable'
            )}
            onDoubleClick={(event) => {
                event.stopPropagation();
                skipBlurCommitRef.current = false;
                setValue(track.name);
                setEditing(true);
            }}
            data-track-name
        >
            {track.name}
        </span>
    );
};
