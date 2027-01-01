import { type ReactElement } from 'react';

import { Save, X } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';

import { type SoundPresetCategory } from '../../../../models/SoundPresetViewTypes';
import { PRESET_CATEGORIES } from '../../../components/Sidebar/sidebarConstants';

import { QuietActionRow } from './QuietActionRow';
import { type SavePresetFormControls, type SelectedInstrumentTrack } from './useInstrumentPresetActions';

type SavePresetFormProps = {
    selectedTrack: SelectedInstrumentTrack | null;
    saveForm: SavePresetFormControls;
};

type SavePresetFieldsProps = {
    name: string;
    category: SoundPresetCategory;
    onNameChange: (value: string) => void;
    onCategoryChange: (value: SoundPresetCategory) => void;
    onSave: () => void;
    onCancel: () => void;
};

function SavePresetFields({
    name,
    category,
    onNameChange,
    onCategoryChange,
    onSave,
    onCancel,
}: SavePresetFieldsProps): ReactElement {
    return (
        <Stack
            gap={1.5}
            className="mt-[7px] mb-[5px] px-2 py-2 rounded-md bg-gradient-to-br from-surface-raised to-surface-base border border-border/40 shadow-sm animate-in fade-in duration-100"
        >
            <Row gap={1}>
                <Input
                    type="text"
                    placeholder="Preset name…"
                    value={name}
                    onChange={(event) => onNameChange(event.target.value)}
                    className="h-7 text-xs flex-1 bg-surface-default border-border/50"
                    onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) {
                            return;
                        }
                        if (event.key === 'Enter') {
                            onSave();
                        }
                    }}
                    autoFocus
                />
                <Button
                    variant="ghost"
                    size="icon-xs"
                    className="h-7 w-7 hover:bg-accent"
                    onClick={onCancel}
                    aria-label="Cancel"
                >
                    <X className="size-3.5" />
                </Button>
            </Row>
            <Row gap={1.5} className="mt-1">
                <DawCompactSelect
                    value={category}
                    onChange={(event) => onCategoryChange(event.target.value as SoundPresetCategory)}
                    tone="inset"
                    className="flex-1 text-[11px] h-7"
                >
                    {PRESET_CATEGORIES.map((presetCategory) => (
                        <option key={presetCategory} value={presetCategory}>
                            {presetCategory}
                        </option>
                    ))}
                </DawCompactSelect>
                <Button
                    variant="default"
                    size="xs"
                    className="text-[11px] h-7 px-3"
                    onClick={onSave}
                    disabled={!name.trim()}
                >
                    Save
                </Button>
            </Row>
        </Stack>
    );
}

export function SavePresetForm({ selectedTrack, saveForm }: SavePresetFormProps): ReactElement {
    const showSaveAction = selectedTrack !== null && !saveForm.show;
    return (
        <>
            {showSaveAction ? (
                <QuietActionRow
                    icon={Save}
                    label="Save as Preset"
                    description={`Save "${selectedTrack.name}" as preset`}
                    accessibleName={`Save as Preset: "${selectedTrack.name}"`}
                    onClick={saveForm.open}
                />
            ) : null}
            {saveForm.show && selectedTrack !== null ? (
                <SavePresetFields
                    name={saveForm.name}
                    category={saveForm.category}
                    onNameChange={saveForm.setName}
                    onCategoryChange={saveForm.setCategory}
                    onSave={saveForm.submit}
                    onCancel={saveForm.cancel}
                />
            ) : null}
        </>
    );
}
