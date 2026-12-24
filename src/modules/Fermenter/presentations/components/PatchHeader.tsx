/**
 * Fermenter's share of its window's title row: the preset slot, the patch keys and the A and B compare keys.
 */
import { type KeyboardEvent, type ReactElement, type ReactNode, type RefObject, useRef, useState } from 'react';

import { RotateCcw, Save, Shuffle } from 'lucide-react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';
import { isPlainEscapePress } from '#/utils/UI/activeDragGesture';

type CompareSlot = 'a' | 'b';

type PatchHeaderProps = {
    patchName: string;
    modified: boolean;
    /** The row has no room to spell out the state, so the preset slot carries it. */
    compactStatus: boolean;
    /** The window's tab row. */
    tabs: ReactNode;
    canStepPreset: boolean;
    onStepPreset: (direction: -1 | 1) => void;
    presetList: {
        keyRef: RefObject<HTMLButtonElement | null>;
        id: string;
        open: boolean;
        onToggle: () => void;
    };
    /** Saves the patch under the name; false when it was not saved. */
    onSave: (name: string) => boolean;
    onReset: () => void;
    onRandomize: () => void;
    /** Null until there is something to compare. */
    activeSlot: CompareSlot | null;
    onShowSlot: (slot: CompareSlot) => void;
};

/** The field takes the preset slot's place and its size. */
function PresetNameField({
    value,
    onChange,
    onSubmit,
    onCancel,
}: {
    value: string;
    onChange: (value: string) => void;
    onSubmit: () => void;
    onCancel: () => void;
}): ReactElement {
    function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
        // Enter and Escape also end a text composition. Safari reports that press only by its key code.
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === 'Enter') {
            onSubmit();
            return;
        }
        if (isPlainEscapePress(event.nativeEvent)) {
            // The floating device window closes on any Escape that nothing inside it has claimed.
            event.preventDefault();
            event.stopPropagation();
            onCancel();
        }
    }

    return (
        <Input
            type="text"
            aria-label="Preset name"
            placeholder="Name…"
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={handleKeyDown}
            className={cn('h-7 w-[214px] shrink-0 px-2 py-0 text-[12.5px] font-[450]', FORCED_EDGE_CLASS_NAME)}
            autoFocus
        />
    );
}

function CompareKeys({ activeSlot, onShowSlot }: Pick<PatchHeaderProps, 'activeSlot' | 'onShowSlot'>): ReactElement {
    return (
        <div role="group" aria-label="Compare patches" className="w-[76px] shrink-0">
            <DawKeySlot size="panel" fullWidth>
                {(['a', 'b'] as const).map((slot) => (
                    <Button
                        key={slot}
                        type="button"
                        variant="segment"
                        size="panel-segment"
                        aria-label={`Show patch ${slot.toUpperCase()}`}
                        aria-pressed={activeSlot === slot}
                        disabled={activeSlot === null}
                        onClick={() => onShowSlot(slot)}
                    >
                        {slot.toUpperCase()}
                    </Button>
                ))}
            </DawKeySlot>
        </div>
    );
}

export const PatchHeader = ({
    patchName,
    modified,
    compactStatus,
    tabs,
    canStepPreset,
    onStepPreset,
    presetList,
    onSave,
    onReset,
    onRandomize,
    activeSlot,
    onShowSlot,
}: PatchHeaderProps): ReactElement => {
    // The name being typed, or null while the field is closed.
    const [draftName, setDraftName] = useState<string | null>(null);
    const saveKeyRef = useRef<HTMLButtonElement>(null);
    const naming = draftName !== null;

    function closeNameField(): void {
        setDraftName(null);
        saveKeyRef.current?.focus();
    }

    function saveDraft(): void {
        const name = draftName?.trim();
        if (name && onSave(name)) {
            closeNameField();
        }
    }

    function pressSaveKey(): void {
        if (naming) {
            saveDraft();
            return;
        }
        setDraftName(patchName === 'Init' ? '' : patchName);
    }

    const patchKeys = (
        // The gaps between the keys let presses through to the window's move control, as the row's own do.
        <div
            role="group"
            aria-label="Current patch"
            data-slot="patch-keys"
            className="flex min-w-0 flex-wrap items-center gap-2.5 data-[slot=patch-keys]:pointer-events-none [&>*]:pointer-events-auto"
        >
            {naming ? (
                <PresetNameField
                    value={draftName}
                    onChange={setDraftName}
                    onSubmit={saveDraft}
                    onCancel={closeNameField}
                />
            ) : (
                <DevicePresetSlot
                    // In front of the name, where a long one cannot truncate it away.
                    name={modified && compactStatus ? `* ${patchName}` : patchName}
                    onPrevious={() => onStepPreset(-1)}
                    onNext={() => onStepPreset(1)}
                    previousLabel="Previous preset"
                    nextLabel="Next preset"
                    disabled={!canStepPreset}
                />
            )}
            <Button
                ref={presetList.keyRef}
                type="button"
                size="panel"
                aria-controls={presetList.id}
                aria-expanded={presetList.open}
                onClick={presetList.onToggle}
            >
                Presets
            </Button>
            <Button
                ref={saveKeyRef}
                type="button"
                size="icon-panel"
                onClick={pressSaveKey}
                aria-label={naming ? 'Save preset' : 'Open save preset dialog'}
            >
                <Save aria-hidden="true" strokeWidth={1.8} />
            </Button>
            <Button type="button" size="icon-panel" onClick={onReset} aria-label="Reset patch to default">
                <RotateCcw aria-hidden="true" strokeWidth={1.8} />
            </Button>
            <Button type="button" size="icon-panel" onClick={onRandomize} aria-label="Randomize patch">
                <Shuffle aria-hidden="true" strokeWidth={1.8} />
            </Button>
            {modified ? (
                <span className={compactStatus ? 'sr-only' : 'text-[11px] text-text-tertiary'}>Modified</span>
            ) : null}
        </div>
    );

    return (
        <DevicePanelHeaderSlots
            preset={patchKeys}
            actions={<CompareKeys activeSlot={activeSlot} onShowSlot={onShowSlot} />}
            tabs={tabs}
        />
    );
};
