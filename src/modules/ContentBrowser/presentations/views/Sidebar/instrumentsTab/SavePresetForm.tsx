import { type ReactElement } from 'react';

import { ChevronRight, Save, Star, X } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawPickerRow } from '#/components/daw/DawPickerRow';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Input } from '#/components/ui/input';

import { type SoundPresetCategory } from '../../../../models/SoundPresetViewTypes';
import { BrowserRouteSection } from '../../../components/Sidebar/BrowserRouteBody';
import { PRESET_CATEGORIES } from '../../../components/Sidebar/sidebarConstants';
import { type SidebarRoute } from '../SidebarTypes';

import { type SavePresetFormControls, type SelectedInstrumentTrack } from './useInstrumentPresetActions';

type SavePresetFormProps = {
    userPresetsCount: number;
    selectedTrack: SelectedInstrumentTrack | null;
    saveForm: SavePresetFormControls;
    pushRoute: (route: SidebarRoute) => void;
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
            className="px-2 py-2 rounded-md bg-gradient-to-br from-surface-raised to-surface-base border border-border/40 shadow-sm animate-in fade-in duration-100"
        >
            <Row gap={1}>
                <Input
                    type="text"
                    placeholder="Preset name…"
                    value={name}
                    onChange={(event) => onNameChange(event.target.value)}
                    className="h-7 text-xs flex-1 bg-surface-default border-border/50 focus-visible:border-border/80"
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
                    className="h-7 w-7 hover:bg-surface-overlay"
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
                    className="flex-1 px-1 text-[11px] h-7 bg-surface-default"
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
                    className="text-[11px] h-7 px-3 bg-[var(--color-accent-orange)] text-orange-950 hover:bg-[var(--color-accent-orange)]/90"
                    onClick={onSave}
                    disabled={!name.trim()}
                >
                    Save
                </Button>
            </Row>
        </Stack>
    );
}

export function SavePresetForm({
    userPresetsCount,
    selectedTrack,
    saveForm,
    pushRoute,
}: SavePresetFormProps): ReactElement {
    return (
        <BrowserRouteSection
            label="User Library"
            labelClassName="font-bold text-[var(--color-accent-orange)]"
            lineClassName="bg-[var(--color-accent-orange)]/15"
        >
            <Row gap={1}>
                <DawPickerRow
                    compact
                    className="flex-1 px-2 py-1.5 bg-gradient-to-br from-surface-raised to-surface-base border border-border/20 transition-colors hover:from-surface-overlay hover:border-border/40 shadow-sm"
                    startSlot={<Star className="size-4 text-[var(--color-accent-peach)]" aria-hidden="true" />}
                    heading="My Presets"
                    description={`${userPresetsCount} saved`}
                    endSlot={
                        <Row gap={1}>
                            <span className="text-[10px] text-muted-foreground tabular-nums">{userPresetsCount}</span>
                            <ChevronRight className="size-3.5 text-muted-foreground opacity-50 group-hover:opacity-100 group-hover:translate-x-0.5 transition-all" />
                        </Row>
                    }
                    onClick={() => pushRoute({ id: 'instruments-user', title: 'My Presets' })}
                />
                {selectedTrack !== null && !saveForm.show ? (
                    <Button
                        variant="ghost"
                        size="icon-xs"
                        className="h-9 w-9 border border-border/20 bg-surface-raised hover:border-border/40 text-muted-foreground hover:text-foreground shadow-sm"
                        onClick={saveForm.open}
                        title={`Save "${selectedTrack.name}" as preset`}
                        aria-label={`Save "${selectedTrack.name}" as preset`}
                    >
                        <Save className="size-4" aria-hidden="true" />
                    </Button>
                ) : null}
            </Row>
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
        </BrowserRouteSection>
    );
}
