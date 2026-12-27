/**
 * PianoRoll context menu — right-click actions for note editing,
 * quantize, transpose, humanize, strum, AI, and groove operations.
 */
import { type ReactElement, useRef } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { useStore } from '#/infra/store/useStore';
import { defaultGrooveTemplateState, grooveTemplateStore } from '#/modules/MIDI/stores';
import { listApplicableGrooveTemplates, type projectPianoRollTakeNotes } from '#/modules/MIDI/useCases';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { type MidiNote } from '../../../models/MidiNoteViewTypes';
import { type PianoRollMenu } from '../../helpers/pianoRollConstants';

import { createPianoRollContextMenuHandlers } from './pianoRoll/pianoRollContextMenuActions';
import {
    PianoRollContextMenuClipboardSection,
    PianoRollContextMenuGrooveSection,
    PianoRollContextMenuHumanizeSection,
    PianoRollContextMenuQuantizeSection,
    PianoRollContextMenuScaleSection,
    PianoRollContextMenuStrumSection,
    PianoRollContextMenuTransformSection,
    PianoRollContextMenuTransposeSection,
    PianoRollContextMenuVelocitySection,
} from './pianoRoll/PianoRollContextMenuSections';

type PianoRollTakeNotes = ReturnType<typeof projectPianoRollTakeNotes>;

type PianoRollContextMenuProps = {
    menu: NonNullable<PianoRollMenu>;
    clipId: string;
    notes: MidiNote[];
    selectedNoteIds: Set<string>;
    onClose: () => void;
    onSelectAll: () => void;
    onClearSelection: () => void;
    takeProjection?: PianoRollTakeNotes;
};

export const PianoRollContextMenu = ({
    menu,
    clipId,
    notes,
    selectedNoteIds,
    onClose,
    onSelectAll,
    onClearSelection,
    takeProjection,
}: PianoRollContextMenuProps): ReactElement => {
    const ref = useRef<HTMLDivElement>(null);
    useContextMenuDismiss(ref, onClose);
    const grooveState = useStore(grooveTemplateStore, defaultGrooveTemplateState);
    const hasFrozenSelection = [...selectedNoteIds].some((id) => takeProjection?.ownersByViewId.has(id));
    const usesFrozenRows = Boolean(
        takeProjection &&
        (hasFrozenSelection || (selectedNoteIds.size === 0 && takeProjection.insertOwnerAtBeat(menu.beat) !== null))
    );
    const handlers = createPianoRollContextMenuHandlers({
        menu,
        clipId,
        notes,
        selectedNoteIds,
        takeProjection,
        usesFrozenRows,
        onClose,
        onSelectAll,
        onClearSelection,
    });
    const showDuplicate = Boolean(usesFrozenRows && takeProjection && selectedNoteIds.size > 0);

    return (
        <DawContextMenuSurface onClose={onClose} ref={ref} x={menu.x} y={menu.y} className="min-w-[170px]" role="menu">
            <PianoRollContextMenuClipboardSection
                handlers={handlers}
                selectedNoteIds={selectedNoteIds}
                showDuplicate={showDuplicate}
            />
            <PianoRollContextMenuQuantizeSection handlers={handlers} />
            <PianoRollContextMenuTransposeSection handlers={handlers} />
            <PianoRollContextMenuScaleSection handlers={handlers} />
            <PianoRollContextMenuTransformSection handlers={handlers} disabled={notes.length === 0} />
            <PianoRollContextMenuVelocitySection handlers={handlers} disabled={notes.length === 0} />
            <PianoRollContextMenuHumanizeSection handlers={handlers} />
            <PianoRollContextMenuStrumSection handlers={handlers} disabled={selectedNoteIds.size < 2} />
            <PianoRollContextMenuGrooveSection
                handlers={handlers}
                grooves={listApplicableGrooveTemplates(grooveState.templates)}
                deleteDisabled={selectedNoteIds.size === 0}
            />
        </DawContextMenuSurface>
    );
};
