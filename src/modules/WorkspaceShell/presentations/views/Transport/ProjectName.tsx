import { type ReactElement, type ReactNode, useEffect, useId, useRef, useState } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { Row } from '#/components/layout';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { shortcutStore, type ShortcutStoreState } from '#/modules/CommandInterface/stores';
import { formatShortcutCombo } from '#/modules/CommandInterface/useCases';
import { RecentProjectsMenu } from '#/modules/Project/presentations/views';
import { renameProject } from '#/modules/Project/useCases';

/** A shortcut as it is bound now, the user's own binding first. */
const readShortcut = (state: ShortcutStoreState | null, id: string): string | undefined => {
    const definition = state?.definitions.find((candidate) => candidate.id === id);
    const combo = (state?.customMappings[id] ?? definition?.defaultKeys)?.[0];
    if (combo === undefined) {
        return undefined;
    }
    return formatShortcutCombo(combo);
};

type ProjectNameProps = {
    name: string;
    dirty: boolean;
    /** Drawn between the name and the saved state. */
    children?: ReactNode;
};

type ProjectNameFieldProps = {
    name: string;
    /** `byKey` says the field was closed from the keyboard, so its focus has nowhere else to be. */
    onClose: (byKey: boolean) => void;
};

const ProjectNameField = ({ name, onClose }: ProjectNameFieldProps): ReactElement => {
    const [value, setValue] = useState(name);
    // A blur can follow the key that closed the field while it is still mounted.
    const closedRef = useRef(false);

    const close = ({ save, byKey }: { save: boolean; byKey: boolean }) => {
        if (closedRef.current) {
            return;
        }
        closedRef.current = true;
        if (save && value.trim() && value !== name) {
            renameProject(value.trim());
        }
        onClose(byKey);
    };

    return (
        <Row shrink={false} className="transport-bar__project-name">
            <DawCompactInput
                aria-label="Project name"
                className="daw-readout-well w-32 px-1.5 font-medium ring-1 ring-ring"
                value={value}
                onChange={(event) => setValue(event.target.value)}
                onBlur={() => close({ save: true, byKey: false })}
                onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) {
                        return;
                    }
                    if (event.key !== 'Enter' && event.key !== 'Escape') {
                        return;
                    }
                    // Its default action would press the name key that takes focus next.
                    event.preventDefault();
                    close({ save: event.key === 'Enter', byKey: true });
                }}
                autoFocus
            />
        </Row>
    );
};

type SavedStateProps = {
    dirty: boolean;
    id: string;
};

const SavedState = ({ dirty, id }: SavedStateProps): ReactElement => {
    if (dirty) {
        return (
            <span id={id} title="Unsaved changes" className="shrink-0 text-[11px] text-text-tertiary">
                Unsaved
            </span>
        );
    }
    // The narrow bar drops this word; see `main.css`.
    return <span className="transport-bar__saved shrink-0 text-[11px] text-text-tertiary">Saved</span>;
};

export const ProjectName = ({ name, dirty, children }: ProjectNameProps): ReactElement => {
    const [editing, setEditing] = useState(false);
    const nameKeyRef = useRef<HTMLButtonElement>(null);
    const returnFocusRef = useRef(false);
    const unsavedId = useId();
    const save = useStoreSelector(shortcutStore, (state) => readShortcut(state, 'project.saveProject'));
    const exportAudio = useStoreSelector(shortcutStore, (state) => readShortcut(state, 'project.openExportDialog'));

    useEffect(() => {
        if (editing || !returnFocusRef.current) {
            return;
        }
        returnFocusRef.current = false;
        nameKeyRef.current?.focus();
    }, [editing]);

    return (
        <>
            {editing ? (
                <ProjectNameField
                    name={name}
                    onClose={(byKey) => {
                        returnFocusRef.current = byKey;
                        setEditing(false);
                    }}
                />
            ) : (
                <RecentProjectsMenu
                    name={name}
                    shortcuts={{ save, exportAudio }}
                    onRename={() => setEditing(true)}
                    triggerRef={nameKeyRef}
                    describedBy={dirty ? unsavedId : undefined}
                />
            )}
            {children}
            <SavedState dirty={dirty} id={unsavedId} />
        </>
    );
};
