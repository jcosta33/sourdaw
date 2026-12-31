import { type ReactElement, useState } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { Button } from '#/components/ui/button';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { type Clip } from '../../../models/TrackViewTypes';
import { TITLE_BUTTON_CLASS_NAME, TITLE_FIELD_CLASS_NAME } from '../../components/Inspector/titleControlClassNames';
import { useTitleRenameFocus } from '../../hooks/useTitleRenameFocus';

type ClipTitleProps = {
    clip: Clip;
};

/** The clip's name in the title row, which turns into its rename field. */
export const ClipTitle = ({ clip }: ClipTitleProps): ReactElement => {
    const [editingName, setEditingName] = useState(false);
    const [nameValue, setNameValue] = useState(clip.name);
    const { titleRef, noteOpening, noteKeyClose, ignoreRepeatedEnter } = useTitleRenameFocus(editingName);

    const commitClipName = (): void => {
        const trimmed = nameValue.trim();
        if (trimmed && trimmed !== clip.name) {
            void executeUserAppAction({
                type: 'renameClip',
                payload: { clipId: clip.id, name: trimmed },
            });
        }
        setEditingName(false);
    };

    const startRename = (): void => {
        setNameValue(clip.name);
        setEditingName(true);
    };

    if (editingName) {
        return (
            <DawCompactInput
                value={nameValue}
                onChange={(event) => setNameValue(event.target.value)}
                onBlur={commitClipName}
                onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) {
                        return;
                    }
                    if (event.key === 'Enter') {
                        // The same press would otherwise click the title that takes focus.
                        event.preventDefault();
                        noteKeyClose();
                        commitClipName();
                    }
                    if (event.key === 'Escape') {
                        noteKeyClose();
                        setNameValue(clip.name);
                        setEditingName(false);
                    }
                }}
                size="micro"
                className={TITLE_FIELD_CLASS_NAME}
                aria-label={`Rename clip ${clip.name}`}
                autoFocus
            />
        );
    }

    return (
        <Button
            ref={titleRef}
            variant="bare"
            size="bare"
            className={TITLE_BUTTON_CLASS_NAME}
            onKeyDown={ignoreRepeatedEnter}
            onDoubleClick={(event) => {
                noteOpening(event);
                startRename();
            }}
            onClick={(event) => {
                // Enter and Space click with no pointer detail; a mouse renames on double-click.
                if (event.detail === 0) {
                    noteOpening(event);
                    startRename();
                }
            }}
            title="Double-click to rename"
        >
            <span className="truncate">{clip.name}</span>
        </Button>
    );
};
