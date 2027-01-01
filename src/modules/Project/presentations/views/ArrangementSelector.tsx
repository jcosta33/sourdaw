import { type FocusEvent, type PointerEvent, type ReactElement, type Ref, useState, useRef, useEffect } from 'react';

import { Edit2 } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import {
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuPortal,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
    DropdownMenuSub,
    DropdownMenuSubContent,
    DropdownMenuSubTrigger,
} from '#/components/ui/dropdown-menu';
import { logger } from '#/infra/logger/appLogger';
import { useStore } from '#/infra/store/useStore';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { cn } from '#/utils/Styles/cn';

import {
    type ArrangementStoreState,
    arrangementStore,
    defaultArrangementStoreState,
} from '../../stores/arrangementStore';
import { createArrangement } from '../../useCases/arrangement/createArrangement';
import { duplicateArrangement } from '../../useCases/arrangement/duplicateArrangement';
import { renameArrangement } from '../../useCases/arrangement/renameArrangement';
import { switchArrangement } from '../../useCases/arrangement/switchArrangement';

const switchTo = (id: string, name: string): void => {
    void switchArrangement(id).catch((error: unknown) => {
        logger.error(
            new Error(`Failed to switch arrangement "${id}"`, {
                cause: error,
            })
        );
        notifyUser(`Failed to switch to "${name}"`, 'error');
    });
};

type ArrangementNameFieldProps = {
    name: string;
    ref: Ref<HTMLInputElement>;
    onSubmit: (name: string) => void;
};

const ArrangementNameField = ({ name, ref, onSubmit }: ArrangementNameFieldProps): ReactElement => {
    const [value, setValue] = useState(name);
    return (
        <DawCompactInput
            ref={ref}
            type="text"
            size="micro"
            aria-label="Arrangement name"
            className="my-1 ml-[26px] mr-2 h-5 min-w-0 flex-1 bg-background/50 px-1"
            value={value}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
                // The menu would read a letter or an arrow typed here as its own.
                event.stopPropagation();
                if (event.nativeEvent.isComposing) {
                    return;
                }
                if (event.key === 'Enter') {
                    onSubmit(value);
                }
            }}
            onBlur={() => onSubmit(value)}
            onClick={(event) => event.stopPropagation()}
        />
    );
};

type ArrangementRowProps = {
    id: string;
    name: string;
    isActive: boolean;
    radioRef: (element: HTMLDivElement | null) => void;
    onFocusRow: () => void;
    onStartRename: () => void;
};

const ArrangementRow = ({
    id,
    name,
    isActive,
    radioRef,
    onFocusRow,
    onStartRename,
}: ArrangementRowProps): ReactElement => (
    <div className="group flex min-w-0 items-center">
        <DropdownMenuRadioItem
            ref={radioRef}
            value={id}
            className="min-w-0 flex-1 cursor-pointer"
            onFocus={onFocusRow}
            onSelect={(event) => {
                // Switching leaves the list open, so the next one is a step away.
                event.preventDefault();
                switchTo(id, name);
            }}
        >
            <span className="min-w-0 truncate" title={name}>
                {name}
            </span>
        </DropdownMenuRadioItem>
        <DropdownMenuItem
            aria-label={`Rename ${name}`}
            className={cn(
                'shrink-0 justify-center px-1 [&>svg]:static [&>svg]:translate-y-0',
                isActive ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
            )}
            onSelect={(event) => {
                event.preventDefault();
                onStartRename();
            }}
        >
            <Edit2 className="size-3" aria-hidden="true" />
        </DropdownMenuItem>
    </div>
);

type ArrangementSelectorProps = {
    /** Lets the menu above hold its pointer handling while a name is being typed. */
    onRenamingChange?: (renaming: boolean) => void;
};

type RowFocusInput = {
    open: boolean;
    arrangements: ArrangementStoreState['arrangements'];
    activeArrangementId: string | null;
    editingId: string | null;
    renderedEditingId: string | null;
    changeEditing: (id: string | null) => void;
};

/** Where focus goes as rows are renamed, added and removed. */
const useRowFocus = ({
    open,
    arrangements,
    activeArrangementId,
    editingId,
    renderedEditingId,
    changeEditing,
}: RowFocusInput) => {
    const inputRef = useRef<HTMLInputElement>(null);
    const radioRefs = useRef<Map<string, HTMLDivElement>>(new Map());
    const lastRowIdRef = useRef<string | null>(null);
    const newArrangementRef = useRef<HTMLDivElement>(null);
    const duplicateArrangementRef = useRef<HTMLDivElement>(null);
    const currentArrangement = arrangements.find((arr) => arr.id === activeArrangementId);

    const focusRow = (preferredId: string | null): void => {
        const radios = radioRefs.current;
        const radio =
            radios.get(preferredId ?? '') ?? radios.get(activeArrangementId ?? '') ?? radios.values().next().value;
        const target = radio ?? newArrangementRef.current;
        target?.focus();
    };

    useEffect(() => {
        if (!renderedEditingId || !inputRef.current) {
            return;
        }
        inputRef.current.focus();
        inputRef.current.select();
    }, [renderedEditingId]);

    useEffect(() => {
        if (editingId && !renderedEditingId) {
            changeEditing(null);
        }
        if (!open || renderedEditingId) {
            return;
        }
        if (!currentArrangement && document.activeElement === duplicateArrangementRef.current) {
            newArrangementRef.current?.focus();
            return;
        }
        // A row or field that left the list takes its focus to the page or to the menu itself.
        const focused = document.activeElement;
        if (focused === document.body || focused?.getAttribute('role') === 'menu') {
            focusRow(lastRowIdRef.current);
        }
    }, [arrangements, editingId, currentArrangement, open, renderedEditingId]);

    const setRowElement = (id: string, element: HTMLDivElement | null): void => {
        if (element) {
            radioRefs.current.set(id, element);
        } else {
            radioRefs.current.delete(id);
        }
    };

    const rememberRow = (id: string | null): void => {
        lastRowIdRef.current = id;
    };

    return {
        inputRef,
        newArrangementRef,
        duplicateArrangementRef,
        currentArrangement,
        focusRow,
        setRowElement,
        rememberRow,
    };
};

/** The open state and the rename in progress. */
const useArrangementList = (
    state: ArrangementStoreState | null,
    onRenamingChange: ArrangementSelectorProps['onRenamingChange']
) => {
    const [open, setOpen] = useState(false);
    const [editingId, setEditingId] = useState<string | null>(null);
    const entryPendingRef = useRef(false);

    const arrangements = state?.arrangements ?? [];
    const activeArrangementId = state?.activeArrangementId ?? null;
    const renderedEditingId = arrangements.some((arr) => arr.id === editingId) ? editingId : null;

    const changeEditing = (id: string | null): void => {
        setEditingId(id);
        onRenamingChange?.(id !== null);
    };

    const rows = useRowFocus({ open, arrangements, activeArrangementId, editingId, renderedEditingId, changeEditing });

    const submitRename = (id: string, name: string): void => {
        if (name.trim()) {
            renameArrangement(id, name.trim());
        }
        changeEditing(null);
    };

    /** While a name is being typed, the pointer must not move the menu's focus: that would end the rename. */
    const holdFocus = (event: PointerEvent): void => {
        if (renderedEditingId) {
            event.preventDefault();
        }
    };

    const changeOpen = (next: boolean): void => {
        if (!next && renderedEditingId) {
            return;
        }
        entryPendingRef.current = next;
        rows.rememberRow(null);
        setOpen(next);
    };

    /** Opened from the keyboard, the menu enters on the active arrangement. */
    const enterOnActiveRow = (event: FocusEvent): void => {
        if (!entryPendingRef.current || event.target === event.currentTarget) {
            return;
        }
        entryPendingRef.current = false;
        rows.focusRow(activeArrangementId);
    };

    const movePointer = (event: PointerEvent): void => {
        entryPendingRef.current = false;
        holdFocus(event);
    };

    const cancelRename = (event: KeyboardEvent): void => {
        if (renderedEditingId) {
            event.preventDefault();
            // While an IME composes the name, Escape is the IME's.
            if (!event.isComposing) {
                changeEditing(null);
            }
        }
    };

    const startRename = (id: string): void => {
        rows.rememberRow(id);
        changeEditing(id);
    };

    return {
        rows,
        open,
        changeOpen,
        renderedEditingId,
        enterOnActiveRow,
        movePointer,
        holdFocus,
        cancelRename,
        startRename,
        submitRename,
    };
};

type ArrangementRowsProps = {
    state: ArrangementStoreState;
    editingId: string | null;
    inputRef: Ref<HTMLInputElement>;
    onSubmitRename: (id: string, name: string) => void;
    onSetRowElement: (id: string, element: HTMLDivElement | null) => void;
    onRememberRow: (id: string) => void;
    onStartRename: (id: string) => void;
};

const ArrangementRows = ({
    state,
    editingId,
    inputRef,
    onSubmitRename,
    onSetRowElement,
    onRememberRow,
    onStartRename,
}: ArrangementRowsProps): ReactElement => (
    <DropdownMenuRadioGroup value={state.activeArrangementId} className="max-h-[300px] overflow-y-auto">
        {state.arrangements.map((arr) => {
            if (editingId === arr.id) {
                return (
                    <div key={arr.id} className="flex items-center">
                        <ArrangementNameField
                            ref={inputRef}
                            name={arr.name}
                            onSubmit={(name) => onSubmitRename(arr.id, name)}
                        />
                    </div>
                );
            }
            return (
                <ArrangementRow
                    key={arr.id}
                    id={arr.id}
                    name={arr.name}
                    isActive={arr.id === state.activeArrangementId}
                    radioRef={(element) => onSetRowElement(arr.id, element)}
                    onFocusRow={() => onRememberRow(arr.id)}
                    onStartRename={() => onStartRename(arr.id)}
                />
            );
        })}
    </DropdownMenuRadioGroup>
);

/** The Project menu's second level for arrangements: switch, rename, new and duplicate. */
export const ArrangementSelector = ({ onRenamingChange }: ArrangementSelectorProps): ReactElement | null => {
    // §212.1 — Typed default instead of non-null assertion on live value.
    const state = useStore(arrangementStore, defaultArrangementStoreState);
    // Destructured: the result holds refs, and reading a property off it in render counts as a ref read.
    const {
        rows,
        open,
        changeOpen,
        renderedEditingId,
        enterOnActiveRow,
        movePointer,
        holdFocus,
        cancelRename,
        startRename,
        submitRename,
    } = useArrangementList(state, onRenamingChange);
    const { inputRef, newArrangementRef, duplicateArrangementRef, currentArrangement, setRowElement, rememberRow } =
        rows;

    if (!state) {
        return null;
    }

    const currentName = currentArrangement?.name ?? 'None';

    return (
        <DropdownMenuSub open={open} onOpenChange={changeOpen}>
            <DropdownMenuSubTrigger>
                <span className="min-w-0 truncate" title={currentName}>
                    Arrangement: {currentName}
                </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal>
                <DropdownMenuSubContent
                    loop
                    aria-label="Arrangement menu"
                    aria-labelledby={undefined}
                    className="w-56 select-none"
                    onPointerMoveCapture={movePointer}
                    onPointerOutCapture={holdFocus}
                    onFocus={enterOnActiveRow}
                    onEscapeKeyDown={cancelRename}
                >
                    <DropdownMenuLabel>Arrangements</DropdownMenuLabel>

                    <ArrangementRows
                        state={state}
                        editingId={renderedEditingId}
                        inputRef={inputRef}
                        onSubmitRename={submitRename}
                        onSetRowElement={setRowElement}
                        onRememberRow={rememberRow}
                        onStartRename={startRename}
                    />

                    <DropdownMenuSeparator />

                    <DropdownMenuItem
                        ref={newArrangementRef}
                        onSelect={() => createArrangement(`Arrangement ${state.arrangements.length + 1}`)}
                    >
                        New Arrangement
                    </DropdownMenuItem>
                    <DropdownMenuItem
                        ref={duplicateArrangementRef}
                        disabled={!currentArrangement}
                        onSelect={() => duplicateArrangement(state.activeArrangementId)}
                    >
                        Duplicate Current
                    </DropdownMenuItem>
                </DropdownMenuSubContent>
            </DropdownMenuPortal>
        </DropdownMenuSub>
    );
};
