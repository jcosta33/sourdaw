import { type ReactElement, useState } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { Button } from '#/components/ui/button';
import { executeUserAppAction } from '#/modules/Command/useCases';

import { type Track } from '../../../models/TrackViewTypes';
import { InspectorTitleRow } from '../../components/Inspector/InspectorTitleRow';
import { TITLE_BUTTON_CLASS_NAME, TITLE_FIELD_CLASS_NAME } from '../../components/Inspector/titleControlClassNames';
import { useTitleRenameFocus } from '../../hooks/useTitleRenameFocus';

type TrackHeaderSectionProps = {
    track: Track;
};

/** The kind written beside a track's name. Audio, MIDI and master tracks carry none. */
const TRACK_KIND_LABELS: Record<Track['kind'], string | undefined> = {
    audio: undefined,
    midi: undefined,
    master: undefined,
    bus: 'Bus',
    vca: 'VCA',
    folder: 'Folder',
};

export const TrackHeaderSection = ({ track }: TrackHeaderSectionProps): ReactElement => {
    const [editingName, setEditingName] = useState(false);
    const [nameValue, setNameValue] = useState(track.name);
    const { titleRef, noteOpening, noteKeyClose, ignoreRepeatedEnter } = useTitleRenameFocus(editingName);

    // The master's name and colour are fixed, so it has a title, a neutral strip and nothing to edit.
    if (track.kind === 'master') {
        return <InspectorTitleRow title={<span className="block truncate">{track.name}</span>} />;
    }

    const commitName = (): void => {
        if (nameValue.trim() && nameValue !== track.name) {
            void executeUserAppAction({
                type: 'renameTrack',
                payload: { trackId: track.id, name: nameValue.trim() },
            });
        }
        setEditingName(false);
    };

    const renderName = (): ReactElement => {
        if (editingName) {
            return (
                <DawCompactInput
                    value={nameValue}
                    onChange={(event) => setNameValue(event.target.value)}
                    onBlur={commitName}
                    onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) {
                            return;
                        }
                        if (event.key === 'Enter') {
                            // The same press would otherwise click the title that takes focus.
                            event.preventDefault();
                            noteKeyClose();
                            commitName();
                        }
                        if (event.key === 'Escape') {
                            noteKeyClose();
                            setEditingName(false);
                        }
                    }}
                    size="micro"
                    className={TITLE_FIELD_CLASS_NAME}
                    aria-label={`Track name for ${track.name}`}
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
                onClick={(event) => {
                    noteOpening(event);
                    setEditingName(true);
                    setNameValue(track.name);
                }}
                aria-label={`Rename track: ${track.name}`}
            >
                <span className="truncate">{track.name}</span>
            </Button>
        );
    };

    return (
        <InspectorTitleRow
            title={renderName()}
            headingName={track.name}
            kind={TRACK_KIND_LABELS[track.kind]}
            color={track.color}
        />
    );
};
