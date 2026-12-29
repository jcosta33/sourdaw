import { type ReactElement, useEffect, useRef, useState } from 'react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawStatusDot } from '#/components/daw/DawStatusDot';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { renameProject, saveProject } from '#/modules/Project/useCases';

type ProjectNameProps = {
    name: string;
    dirty: boolean;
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
        <Row gap={1.5} shrink={false} className="transport-bar__project-name">
            <DawCompactInput
                aria-label="Project name"
                className="transport-bar__project-name-input daw-readout-well w-32 min-w-0 px-1.5 font-medium ring-1 ring-ring"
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

export const ProjectName = ({ name, dirty }: ProjectNameProps): ReactElement => {
    const [editing, setEditing] = useState(false);
    const nameKeyRef = useRef<HTMLButtonElement>(null);
    const returnFocusRef = useRef(false);

    useEffect(() => {
        if (editing || !returnFocusRef.current) {
            return;
        }
        returnFocusRef.current = false;
        nameKeyRef.current?.focus();
    }, [editing]);

    if (editing) {
        return (
            <ProjectNameField
                name={name}
                onClose={(byKey) => {
                    returnFocusRef.current = byKey;
                    setEditing(false);
                }}
            />
        );
    }

    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    ref={nameKeyRef}
                    variant="bare"
                    size="bare"
                    type="button"
                    data-testid="project-name"
                    className="transport-bar__project-name daw-readout-well group flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-l-sm rounded-r-none border-r-0 px-2.5 text-xs font-medium text-foreground/80 transition-colors hover:bg-white/[0.04] hover:brightness-[1.06] hover:text-foreground"
                    onClick={() => setEditing(true)}
                    onDoubleClick={() => saveProject({ requestFolderSelection: true })}
                >
                    <span className="max-w-32 min-w-8 truncate" title={name}>
                        {name}
                    </span>
                    {dirty ? (
                        <DawStatusDot
                            tone="peach"
                            pulse
                            style={{
                                boxShadow: '0 0 4px rgba(240,160,96,0.4)',
                                animationDuration: '2s',
                            }}
                            title="Unsaved changes"
                        />
                    ) : null}
                </Button>
            </TooltipTrigger>
            <TooltipContent>Click to rename, double-click to save</TooltipContent>
        </Tooltip>
    );
};
