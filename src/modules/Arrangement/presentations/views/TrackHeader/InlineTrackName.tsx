import { type ReactElement, useState, useRef, useEffect } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { type Track } from '../../../models/Track';

type InlineTrackNameProps = {
    track: Track;
};

export const InlineTrackName = ({ track }: InlineTrackNameProps): ReactElement => {
    const [editing, setEditing] = useState(false);
    const [value, setValue] = useState(track.name);
    const inputRef = useRef<HTMLInputElement>(null);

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
                onBlur={commit}
                onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) {
                        event.stopPropagation();
                        return;
                    }
                    if (event.key === 'Enter') {
                        event.preventDefault();
                        event.stopPropagation();
                        commit();
                    }
                    if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        cancel();
                    }
                }}
                onClick={(event) => event.stopPropagation()}
                size="micro"
                className="flex-1 min-w-0 truncate bg-transparent px-0.5 text-[13px] font-medium text-text-primary"
                aria-label={`Rename track ${track.name}`}
                autoFocus
            />
        );
    }

    return (
        <span
            className="min-w-0 flex-1 truncate text-[13px] font-medium text-text-primary"
            onDoubleClick={(event) => {
                event.stopPropagation();
                setValue(track.name);
                setEditing(true);
            }}
            data-track-name
        >
            {track.name}
        </span>
    );
};
