import {
    type DragEvent as ReactDragEvent,
    type ReactElement,
    type RefObject,
    useEffect,
    useRef,
    useState,
} from 'react';

import { GripVertical, Plus, Trash2 } from 'lucide-react';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';

import { type Modulator } from '../../models/Modulator';
import { modulationDragPreviewStore } from '../../stores/modulationDragPreviewStore';

import { AddMappingPicker, type TrackRef } from './AddMappingPicker';
import { KIND_LABELS } from './modulationMatrixDestinations';

type ModulatorCardProps = {
    modulator: Modulator;
    tracks: TrackRef[];
};

type ModulatorCardHeaderProps = {
    modulator: Modulator;
    pickerOpen: boolean;
    onTogglePicker: () => void;
    mappingButtonRef: RefObject<HTMLButtonElement | null>;
    onDragStart: (event: ReactDragEvent<HTMLButtonElement>) => void;
    onDragEnd: () => void;
};

function clearOwnedModulatorDrag(modulatorId: string): void {
    if (modulationDragPreviewStore.value?.modulatorId === modulatorId) {
        modulationDragPreviewStore.set({ modulatorId: null, projectAuthority: null });
    }
}

function ModulatorCardHeader({
    modulator,
    pickerOpen,
    onTogglePicker,
    mappingButtonRef,
    onDragStart,
    onDragEnd,
}: ModulatorCardHeaderProps): ReactElement {
    return (
        <Row gap={2}>
            <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                draggable={modulator.enabled}
                onDragStart={onDragStart}
                onDragEnd={onDragEnd}
                aria-label={`Drag modulator ${modulator.name} to a parameter`}
                title="Drag to a device parameter"
                className="cursor-grab disabled:cursor-not-allowed"
                disabled={!modulator.enabled}
            >
                <GripVertical className="size-3.5" />
            </Button>
            <DawCompactInput
                value={modulator.name}
                onChange={(event) => {
                    void executeUserAppAction({
                        type: 'updateModulator',
                        payload: { modulatorId: modulator.id, patch: { name: event.target.value } },
                    });
                }}
                aria-label={`Rename modulator ${modulator.name.trim() || modulator.id}`}
                className="max-w-[160px]"
            />
            <span className="rounded-sm bg-surface-inset px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wider text-muted-foreground">
                {KIND_LABELS[modulator.kind]}
            </span>
            <Row as="label" gap={1} className="ml-2 text-[10px] text-muted-foreground">
                <DawCompactCheckbox
                    type="checkbox"
                    checked={modulator.enabled}
                    onChange={(event) => {
                        void executeUserAppAction({
                            type: 'updateModulator',
                            payload: { modulatorId: modulator.id, patch: { enabled: event.target.checked } },
                        });
                    }}
                />
                Enabled
            </Row>
            <div className="flex-1" />
            <Button
                ref={mappingButtonRef}
                variant="ghost"
                size="xs"
                aria-expanded={pickerOpen}
                onClick={onTogglePicker}
            >
                <Plus className="size-3" />
                <span className="ml-1">Add Mapping</span>
            </Button>
            <Button
                variant="ghost"
                size="icon-xs"
                onClick={() => {
                    void executeUserAppAction({ type: 'removeModulator', payload: { modulatorId: modulator.id } });
                }}
                aria-label={`Remove modulator ${modulator.name}`}
            >
                <Trash2 className="size-3.5" />
            </Button>
        </Row>
    );
}

export const ModulatorCard = ({ modulator, tracks }: ModulatorCardProps): ReactElement => {
    const [pickerOpen, setPickerOpen] = useState(false);
    const mappingButtonRef = useRef<HTMLButtonElement>(null);
    const closePicker = () => {
        setPickerOpen(false);
        mappingButtonRef.current?.focus();
    };

    useEffect(() => {
        const clearOwnedDrag = (): void => {
            clearOwnedModulatorDrag(modulator.id);
        };
        const cancelOnEscape = (event: KeyboardEvent): void => {
            if (event.key === 'Escape') {
                clearOwnedDrag();
            }
        };
        window.addEventListener('keydown', cancelOnEscape);
        window.addEventListener('blur', clearOwnedDrag);
        return () => {
            window.removeEventListener('keydown', cancelOnEscape);
            window.removeEventListener('blur', clearOwnedDrag);
            clearOwnedDrag();
        };
    }, [modulator.id]);

    const handleDragStart = (event: ReactDragEvent<HTMLButtonElement>): void => {
        const projectAuthority = captureProjectTransitionAuthority();
        event.dataTransfer.setData('application/x-sourdaw-modulator', modulator.id);
        event.dataTransfer.effectAllowed = 'copy';
        modulationDragPreviewStore.set({ modulatorId: modulator.id, projectAuthority });
    };

    const handleDragEnd = (): void => {
        clearOwnedModulatorDrag(modulator.id);
    };

    return (
        <Stack gap={1.5} className="rounded-sm border border-border-hairline bg-surface-base/50 p-2">
            <ModulatorCardHeader
                modulator={modulator}
                pickerOpen={pickerOpen}
                onTogglePicker={() => setPickerOpen((open) => !open)}
                mappingButtonRef={mappingButtonRef}
                onDragStart={handleDragStart}
                onDragEnd={handleDragEnd}
            />
            {pickerOpen ? <AddMappingPicker modulator={modulator} tracks={tracks} onClose={closePicker} /> : null}
        </Stack>
    );
};
