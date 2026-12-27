/** The band's "Add track" key: the track kinds and templates, then what is added to the header rows. */

import { type ReactElement, useRef } from 'react';

import { FileStack, GitBranch, Mic2, Music, SlidersHorizontal } from 'lucide-react';

import { DawMenuSectionLabel } from '#/components/daw/DawMenuParts';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuSub,
    DropdownMenuSubContent,
    DropdownMenuSubTrigger,
    DropdownMenuTrigger,
} from '#/components/ui/dropdown-menu';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { playheadPositionRef } from '#/modules/Transport/stores';

import { getTrackTemplates } from '../../useCases/getTrackTemplates';

import { addSectionAt } from './addSectionAt';
import {
    ADJUSTMENT_EFFECT_TYPES,
    createAdjustmentLayerOfType,
    getAdjustmentEffectLabel,
} from './adjustmentEffectTypes';
import { TrackListBandKey } from './TrackListBandKey';

const MENU_ITEM_CLASS = 'px-3 text-xs cursor-pointer';

type TrackListAddMenuProps = {
    /** Opens the chord picker over the timeline; `opener` gets the focus back when it closes. */
    onAddChord?: (opener: HTMLElement | null) => void;
};

const addTrack = (kind: 'audio' | 'midi' | 'bus' | 'vca'): void => {
    // The undoable `addTrack` action, not the bare use case, which captures no inverse (issue #3696).
    void executeUserAppAction({ type: 'addTrack', payload: { kind } });
};

const TrackTemplateItems = (): ReactElement | null => {
    const templates = getTrackTemplates();
    if (templates.length === 0) {
        return null;
    }

    const loadTemplate = (templateId: string): void => {
        void executeUserAppAction({ type: 'loadTrackTemplate', payload: { templateId } });
    };

    return (
        <>
            <DropdownMenuSeparator className="border-border/50" />
            <DawMenuSectionLabel>Templates</DawMenuSectionLabel>
            {templates.map((template) => (
                <DropdownMenuItem
                    key={template.id}
                    onClick={() => loadTemplate(template.id)}
                    className={MENU_ITEM_CLASS}
                >
                    <FileStack className="size-3 text-[var(--color-accent-lavender)]" aria-hidden="true" />
                    {template.name}
                </DropdownMenuItem>
            ))}
        </>
    );
};

const HeaderRowItems = ({ onChooseChord }: { onChooseChord?: () => void }): ReactElement => (
    <>
        <DropdownMenuSeparator className="border-border/50" />
        <DropdownMenuSub>
            <DropdownMenuSubTrigger className={MENU_ITEM_CLASS}>Add adjustment layer</DropdownMenuSubTrigger>
            <DropdownMenuSubContent loop>
                {ADJUSTMENT_EFFECT_TYPES.map((effectType) => (
                    <DropdownMenuItem key={effectType} onClick={() => createAdjustmentLayerOfType(effectType)}>
                        {getAdjustmentEffectLabel(effectType)}
                    </DropdownMenuItem>
                ))}
            </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuItem onClick={() => addSectionAt(playheadPositionRef.current)} className={MENU_ITEM_CLASS}>
            Add section
        </DropdownMenuItem>
        {onChooseChord ? (
            <DropdownMenuItem onClick={onChooseChord} className={MENU_ITEM_CLASS}>
                Add chord
            </DropdownMenuItem>
        ) : null}
    </>
);

export const TrackListAddMenu = ({ onAddChord }: TrackListAddMenuProps): ReactElement => {
    const triggerRef = useRef<HTMLButtonElement>(null);
    const isChordChosenRef = useRef(false);

    const chooseChord = (): void => {
        isChordChosenRef.current = true;
    };

    // The picker opens once the menu has gone, so the closing menu cannot take the focus from it.
    const handleCloseAutoFocus = (event: Event): void => {
        if (!isChordChosenRef.current) {
            return;
        }
        isChordChosenRef.current = false;
        event.preventDefault();
        onAddChord?.(triggerRef.current);
    };

    return (
        // A flex box, so that no line height pushes this key off the level of the other two.
        <div className="flex" data-testid="add-track-button" data-onboarding="add-track">
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <TrackListBandKey ref={triggerRef} aria-label="Add track" tooltip="Add Track">
                        <svg
                            viewBox="0 0 24 24"
                            className="size-4"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth={1.8}
                            strokeLinecap="round"
                            aria-hidden="true"
                        >
                            <path d="M12 5v14M5 12h14" />
                        </svg>
                    </TrackListBandKey>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                    align="end"
                    sideOffset={4}
                    className="w-52"
                    onCloseAutoFocus={handleCloseAutoFocus}
                >
                    <DropdownMenuItem
                        onClick={() => addTrack('audio')}
                        data-testid="add-track-audio"
                        className={MENU_ITEM_CLASS}
                    >
                        <Mic2 className="size-3 text-[var(--color-accent-cyan)]" aria-hidden="true" />
                        Audio Track
                    </DropdownMenuItem>
                    <DropdownMenuItem
                        onClick={() => addTrack('midi')}
                        data-testid="add-track-midi"
                        className={MENU_ITEM_CLASS}
                    >
                        <Music className="size-3 text-[var(--color-accent-mint)]" aria-hidden="true" />
                        MIDI Track
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => addTrack('bus')} className={MENU_ITEM_CLASS}>
                        <GitBranch className="size-3 text-[var(--color-accent-peach)]" aria-hidden="true" />
                        Bus Track
                    </DropdownMenuItem>
                    <DropdownMenuItem
                        onClick={() => addTrack('vca')}
                        data-testid="add-track-vca"
                        className={MENU_ITEM_CLASS}
                    >
                        <SlidersHorizontal className="size-3 text-[var(--color-accent-cyan)]" aria-hidden="true" />
                        VCA Track
                    </DropdownMenuItem>
                    <TrackTemplateItems />
                    <HeaderRowItems onChooseChord={onAddChord ? chooseChord : undefined} />
                </DropdownMenuContent>
            </DropdownMenu>
        </div>
    );
};
