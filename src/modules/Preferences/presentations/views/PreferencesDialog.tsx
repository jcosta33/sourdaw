import { type ReactElement, useState } from 'react';

import { KeyboardMusic, AudioLines, Keyboard, Palette, Cpu, Sparkles, Settings, LayoutTemplate } from 'lucide-react';

import { DawDialogFooter } from '#/components/daw/DawDialogFooter';
import { DawSideRail } from '#/components/daw/DawSideRail';
import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '#/components/ui/dialog';
import { Separator } from '#/components/ui/separator';
import { useStore } from '#/infra/store/useStore';
import { AudioDevicePicker, PluginScanSettings } from '#/modules/AudioEngine/presentations/views';
import { cn } from '#/utils/Styles/cn';

import { type PreferencesSection } from '../../events/PreferencesEvents';
import { defaultPreferences, type Preferences } from '../../models/Preferences';
import { preferencesStore } from '../../stores/preferencesStore';
import { AUDIO_PROCESSING_PROFILE_GUIDANCE } from '../../useCases/audioProcessingProfileGuidance';
import { resetPreferences } from '../../useCases/resetPreferences';
import { SHORTCUT_PREFERENCES_LABELS } from '../../useCases/shortcutPreferencesLabels';
import { updatePreferences } from '../../useCases/updatePreferences';

import { AiSection } from './preferences/AiSection';
import { AppearanceSection } from './preferences/AppearanceSection';
import { GeneralSection } from './preferences/GeneralSection';
import { LayoutSection } from './preferences/LayoutSection';
import { MidiSection } from './preferences/MidiSection';
import { PerformanceSection } from './preferences/PerformanceSection';
import { PreferencesPage } from './PreferencesPage';
import { FieldGroup } from './preferencesShared';
import { ShortcutsSection } from './ShortcutsSection';

// ── Types ─────────────────────────────────────────────────────────────

type PreferencesDialogProps = {
    open: boolean;
    onClose: () => void;
    /** Section to show each time the dialog opens; absent keeps the section the user last viewed. */
    requestedSection?: PreferencesSection;
};

// The page list is this window's main tabs, so the chosen page stays pressed in where other chosen items lie flat.
const PAGE_TAB_CLASS_NAMES = {
    selected: 'font-medium daw-recess daw-forced-on text-choice',
    idle: 'text-choice-idle hover:bg-surface-raised/60 hover:text-text-primary',
} as const;

// Button's own classes hide the outline, so the row's has to be turned back on.
const PAGE_FOCUS_CLASS_NAME = `${FOCUS_ROW_CLASS_NAME} focus-visible:ring-0 focus-visible:outline-solid`;

type NavItem = {
    id: PreferencesSection;
    label: string;
    icon: ReactElement;
};

const NAV_ITEMS: NavItem[] = [
    { id: 'general', label: 'General', icon: <Settings className="size-3.5" /> },
    { id: 'appearance', label: 'Appearance', icon: <Palette className="size-3.5" /> },
    { id: 'layout', label: 'Layout', icon: <LayoutTemplate className="size-3.5" /> },
    { id: 'audio', label: 'Audio', icon: <AudioLines className="size-3.5" /> },
    { id: 'midi', label: 'MIDI', icon: <KeyboardMusic className="size-3.5" /> },
    { id: 'performance', label: AUDIO_PROCESSING_PROFILE_GUIDANCE.section, icon: <Cpu className="size-3.5" /> },
    { id: 'ai', label: 'AI', icon: <Sparkles className="size-3.5" /> },
    { id: 'shortcuts', label: SHORTCUT_PREFERENCES_LABELS.section, icon: <Keyboard className="size-3.5" /> },
];

// ── Section props ─────────────────────────────────────────────────────

type SectionProps = {
    prefs: Preferences;
    update: (partial: Partial<Preferences>) => void;
};

// ── Main dialog ───────────────────────────────────────────────────────

export const PreferencesDialog = ({ open, onClose, requestedSection }: PreferencesDialogProps): ReactElement => {
    const prefs = useStore<Preferences>(preferencesStore, defaultPreferences);
    const [section, setSection] = useState<PreferencesSection>('general');
    const [wasOpen, setWasOpen] = useState(false);
    if (open !== wasOpen) {
        setWasOpen(open);
        if (open && requestedSection !== undefined) {
            setSection(requestedSection);
        }
    }

    const update = (partial: Partial<Preferences>): void => {
        updatePreferences({ patch: partial });
    };

    return (
        <Dialog
            open={open}
            onOpenChange={(isOpen) => {
                if (!isOpen) {
                    onClose();
                }
            }}
        >
            <DialogContent size="workspace">
                <Row align="stretch" className="h-full min-h-0 overflow-hidden">
                    {/* ── Sidebar navigation ── */}
                    <DawSideRail className="w-[180px] overflow-y-auto p-3">
                        <Stack as="nav" aria-label="Preferences sections" gap={0.5} className="h-max min-h-full">
                            <DialogHeader className="mb-3 pt-2">
                                <DialogTitle>{SHORTCUT_PREFERENCES_LABELS.dialog}</DialogTitle>
                            </DialogHeader>
                            {NAV_ITEMS.map((item) => (
                                <Button
                                    variant="bare"
                                    size="bare"
                                    type="button"
                                    key={item.id}
                                    aria-current={section === item.id ? 'page' : undefined}
                                    className={cn(
                                        'flex items-center justify-start gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors',
                                        PAGE_FOCUS_CLASS_NAME,
                                        section === item.id ? PAGE_TAB_CLASS_NAMES.selected : PAGE_TAB_CLASS_NAMES.idle
                                    )}
                                    onClick={() => setSection(item.id)}
                                >
                                    {item.icon}
                                    {item.label}
                                </Button>
                            ))}

                            <DawDialogFooter
                                align="start"
                                className="mt-auto flex-col items-stretch gap-1.5 border-border-soft bg-transparent px-0 py-3 shadow-none"
                            >
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    className="w-full justify-start text-xs text-muted-foreground"
                                    onClick={() => resetPreferences()}
                                >
                                    Reset Defaults
                                </Button>
                                <Button size="sm" className="w-full text-xs" onClick={onClose}>
                                    Done
                                </Button>
                            </DawDialogFooter>
                        </Stack>
                    </DawSideRail>

                    {/* ── Content area ── */}
                    {section === 'general' ? <GeneralSection prefs={prefs} update={update} /> : null}
                    {section === 'appearance' ? <AppearanceSection prefs={prefs} update={update} /> : null}
                    {section === 'layout' ? <LayoutSection prefs={prefs} update={update} /> : null}
                    {section === 'audio' ? <AudioSection prefs={prefs} update={update} /> : null}
                    {section === 'midi' ? <MidiSection prefs={prefs} update={update} /> : null}
                    {section === 'performance' ? <PerformanceSection prefs={prefs} update={update} /> : null}
                    {section === 'ai' ? <AiSection /> : null}
                    {section === 'shortcuts' ? <ShortcutsSection /> : null}
                </Row>
            </DialogContent>
        </Dialog>
    );
};

// ── Audio (kept inline — only 13 lines) ──────────────────────────────

const AudioSection = (_props: SectionProps): ReactElement => (
    <PreferencesPage icon={<AudioLines className="size-4" />} title="Audio">
        <FieldGroup label="Audio Devices">
            <AudioDevicePicker />
        </FieldGroup>

        <Separator />

        <PluginScanSettings />
    </PreferencesPage>
);
