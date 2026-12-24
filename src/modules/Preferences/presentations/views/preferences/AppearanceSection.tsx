import { type ReactElement, useState } from 'react';

import { Sun, Moon, Palette, Monitor } from 'lucide-react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Separator } from '#/components/ui/separator';
import { Slider } from '#/components/ui/slider';

import { PreferencesPage } from '../PreferencesPage';
import { FieldGroup, ToggleRow } from '../preferencesShared';

import type { Preferences } from '../../../models/Preferences';

const themeIcons = {
    system: <Monitor className="size-3" />,
    light: <Sun className="size-3" />,
    dark: <Moon className="size-3" />,
};

type SectionProps = {
    prefs: Preferences;
    update: (partial: Partial<Preferences>) => void;
};

export const AppearanceSection = ({ prefs, update }: SectionProps): ReactElement => {
    const [uiScaleDraft, setUiScaleDraft] = useState(prefs.uiScale * 100);
    const [draftUiScaleSource, setDraftUiScaleSource] = useState(prefs.uiScale);

    // A saved scale that changes from elsewhere replaces the draft.
    if (draftUiScaleSource !== prefs.uiScale) {
        setDraftUiScaleSource(prefs.uiScale);
        setUiScaleDraft(prefs.uiScale * 100);
    }

    return (
        <PreferencesPage icon={<Palette className="size-4" />} title="Appearance">
            <FieldGroup label="Theme">
                <DawKeySlot>
                    {(['system', 'light', 'dark'] as const).map((theme) => (
                        <Button
                            key={theme}
                            variant="segment"
                            aria-pressed={prefs.theme === theme}
                            size="sm"
                            onClick={() => update({ theme })}
                            className="capitalize gap-1"
                        >
                            {themeIcons[theme]}
                            {theme}
                        </Button>
                    ))}
                </DawKeySlot>
            </FieldGroup>

            <Separator />

            <ToggleRow
                label="Colorblind Mode"
                value={prefs.colorblindMode}
                onChange={(value) => update({ colorblindMode: value })}
            />

            <Separator />

            <FieldGroup label="UI Scale">
                <Row gap={2}>
                    <Slider
                        value={[uiScaleDraft]}
                        onValueChange={([value]) => {
                            if (value !== undefined) {
                                setUiScaleDraft(value);
                            }
                        }}
                        onValueCommit={([value]) => {
                            if (value !== undefined) {
                                update({ uiScale: value / 100 });
                            }
                        }}
                        min={50}
                        max={200}
                        step={5}
                        className="flex-1"
                        aria-label="UI Scale"
                    />
                    <span className="text-caption font-mono text-muted-foreground w-8 text-right">
                        {Math.round(uiScaleDraft)}%
                    </span>
                </Row>
                <p className="text-caption text-muted-foreground mt-1.5 leading-relaxed">
                    Adjust the global interface size. Useful for high-DPI displays or custom window scaling.
                </p>
            </FieldGroup>
        </PreferencesPage>
    );
};
