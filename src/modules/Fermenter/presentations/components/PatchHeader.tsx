/**
 * Fermenter's share of its window's title row: the preset slot, the patch keys and the A and B compare keys.
 */
import { type KeyboardEvent, type ReactElement, type ReactNode, type RefObject } from 'react';

import { RotateCcw, Save, Shuffle } from 'lucide-react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { DevicePanelHeaderSlots } from '#/components/daw/DevicePanelHeader';
import { DevicePresetSlot } from '#/components/daw/DevicePresetSlot';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';
import { cn } from '#/utils/Styles/cn';
import { isPlainEscapePress } from '#/utils/UI/activeDragGesture';

import { usePresetNameDraft } from '../hooks/usePresetNameDraft';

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

// A star before the slot's name, where a long one cannot truncate it away. Its empty alternative text keeps it
// out of what the slot's live region announces; the hidden "Modified" says it in words.
const MODIFIED_MARK = "[&_[aria-live]]:before:content-['*_'/'']";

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
            // Focus moves to the save key during this press, whose default action would then click it.
            event.preventDefault();
            // A repeat is Enter still held from the press that opened the field.
            if (!event.repeat) {
                onSubmit();
            }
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
            className="h-7 w-[214px] shrink-0 px-2 py-0 text-[12.5px] font-[450]"
            autoFocus
        />
    );
}

/**
 * For a key that acts once a press, or takes focus after an action: an Enter still held must not press it again.
 */
function claimRepeatedEnter(event: KeyboardEvent<HTMLButtonElement>): void {
    if (event.key === 'Enter' && event.repeat) {
        event.preventDefault();
    }
}

const NOTHING_TO_COMPARE = 'Load a preset to compare it with your patch.';

// Each key stands in its reason's box, which shrinks to the key, so the key takes the width of its column
// (76px less the group's line, inset and gap, halved) and the corner the group gives a key of its own.
const COMPARE_KEY_SHAPE = 'flex w-[35px] rounded-[3px]';
// Drawn like a `disabled` key, which it cannot be: that would drop the focus Undo can leave on it.
const UNAVAILABLE_COMPARE_KEY =
    'cursor-default text-label-unavailable hover:text-label-unavailable hover:bg-transparent forced-colors:text-[GrayText]';

function CompareKeys({ activeSlot, onShowSlot }: Pick<PatchHeaderProps, 'activeSlot' | 'onShowSlot'>): ReactElement {
    const unavailable = activeSlot === null;

    return (
        <div role="group" aria-label="Compare patches" className="w-[76px] shrink-0">
            <DawKeySlot size="panel" fullWidth>
                {(['a', 'b'] as const).map((slot) => (
                    <DeviceControlReason key={slot} reason={unavailable ? NOTHING_TO_COMPARE : null}>
                        {(reasonId) => (
                            <Button
                                type="button"
                                variant="segment"
                                size="panel-segment"
                                className={cn(COMPARE_KEY_SHAPE, unavailable && UNAVAILABLE_COMPARE_KEY)}
                                aria-label={`Show patch ${slot.toUpperCase()}`}
                                aria-pressed={activeSlot === slot}
                                aria-disabled={unavailable || undefined}
                                aria-describedby={reasonId}
                                onClick={unavailable ? undefined : () => onShowSlot(slot)}
                            >
                                {slot.toUpperCase()}
                            </Button>
                        )}
                    </DeviceControlReason>
                ))}
            </DawKeySlot>
        </div>
    );
}

type PatchKeysProps = Omit<PatchHeaderProps, 'tabs' | 'activeSlot' | 'onShowSlot'>;

// Between 642px, where the window's row becomes one line, and 700px the drawn 10px between keys do not fit. The
// container is 2px narrower than the window.
const KEY_GAP = 'gap-2.5 @min-[640px]/device-window:@max-[698px]/device-window:gap-1';

type PatchIconKeysProps = {
    saveKeyRef: RefObject<HTMLButtonElement | null>;
    saveLabel: string;
    onPressSave: () => void;
    onReset: () => void;
    onRandomize: () => void;
};

// One box, so that a narrow row wraps the three keys together.
function PatchIconKeys({ saveKeyRef, saveLabel, onPressSave, onReset, onRandomize }: PatchIconKeysProps): ReactElement {
    return (
        <div
            data-slot="patch-icon-keys"
            className={cn(
                'flex shrink-0 data-[slot=patch-icon-keys]:pointer-events-none [&>*]:pointer-events-auto',
                KEY_GAP
            )}
        >
            <Button
                ref={saveKeyRef}
                type="button"
                size="icon-panel"
                onKeyDown={claimRepeatedEnter}
                onClick={onPressSave}
                aria-label={saveLabel}
            >
                {/* Lucide's shapes fill more of their box than the drawn ones: 12px shows at the drawn size. */}
                <Save aria-hidden="true" className="size-3" strokeWidth={2.25} />
            </Button>
            <Button
                type="button"
                size="icon-panel"
                onKeyDown={claimRepeatedEnter}
                onClick={onReset}
                aria-label="Reset patch to default"
            >
                {/* The drawn arrow is taller than it is wide, so this square one takes a pixel more. */}
                <RotateCcw aria-hidden="true" className="size-[13px]" strokeWidth={2.03} />
            </Button>
            <Button
                type="button"
                size="icon-panel"
                onKeyDown={claimRepeatedEnter}
                onClick={onRandomize}
                aria-label="Randomize patch"
            >
                <Shuffle aria-hidden="true" className="size-3" strokeWidth={2.25} />
            </Button>
        </div>
    );
}

function PatchKeys({
    patchName,
    modified,
    compactStatus,
    canStepPreset,
    onStepPreset,
    presetList,
    onSave,
    onReset,
    onRandomize,
}: PatchKeysProps): ReactElement {
    const draft = usePresetNameDraft(patchName, onSave);
    const naming = draft.name !== null;

    return (
        // The gaps between the keys let presses through to the window's move control, as the row's own do.
        <div
            role="group"
            aria-label="Current patch"
            data-slot="patch-keys"
            className={cn(
                'flex min-w-0 flex-wrap items-center data-[slot=patch-keys]:pointer-events-none [&>*]:pointer-events-auto',
                KEY_GAP,
                modified && compactStatus && MODIFIED_MARK
            )}
        >
            {draft.name !== null ? (
                <PresetNameField
                    value={draft.name}
                    onChange={draft.change}
                    onSubmit={draft.submit}
                    onCancel={draft.cancel}
                />
            ) : (
                <DevicePresetSlot
                    name={patchName}
                    onPrevious={() => onStepPreset(-1)}
                    onNext={() => onStepPreset(1)}
                    previousLabel="Previous preset"
                    nextLabel="Next preset"
                    stepDisabledReason={canStepPreset ? undefined : "No presets match the list's filter."}
                />
            )}
            <Button
                ref={presetList.keyRef}
                type="button"
                size="panel"
                onKeyDown={claimRepeatedEnter}
                aria-controls={presetList.id}
                aria-expanded={presetList.open}
                onClick={presetList.onToggle}
            >
                Presets
            </Button>
            <PatchIconKeys
                saveKeyRef={draft.saveKeyRef}
                saveLabel={naming ? 'Save preset' : 'Open save preset dialog'}
                onPressSave={draft.pressSaveKey}
                onReset={onReset}
                onRandomize={onRandomize}
            />
            {modified ? (
                <span className={compactStatus ? 'sr-only' : 'text-[11px] text-text-tertiary'}>Modified</span>
            ) : null}
        </div>
    );
}

export const PatchHeader = ({ tabs, activeSlot, onShowSlot, ...patch }: PatchHeaderProps): ReactElement => (
    <DevicePanelHeaderSlots
        preset={<PatchKeys {...patch} />}
        actions={<CompareKeys activeSlot={activeSlot} onShowSlot={onShowSlot} />}
        tabs={tabs}
    />
);
