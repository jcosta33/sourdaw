import { type ReactElement, useState } from 'react';

import { XIcon } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Dialog, DialogClose, DialogContent } from '#/components/ui/dialog';
import { useStore } from '#/infra/store/useStore';
import { AudioDevicePicker, PluginScanSettings } from '#/modules/AudioEngine/presentations/views';

import { type PreferencesSection } from '../../events/PreferencesEvents';
import { defaultPreferences, type Preferences } from '../../models/Preferences';
import { preferencesStore } from '../../stores/preferencesStore';
import { SHORTCUT_PREFERENCES_LABELS } from '../../useCases/shortcutPreferencesLabels';
import { updatePreferences } from '../../useCases/updatePreferences';

import { AiSection } from './preferences/AiSection';
import { AppearanceSection } from './preferences/AppearanceSection';
import { GeneralSection } from './preferences/GeneralSection';
import { MidiSection } from './preferences/MidiSection';
import { OutputLatencySection } from './preferences/OutputLatencySection';
import { PerformanceSection } from './preferences/PerformanceSection';
import { PrivacySection } from './preferences/PrivacySection';
import { PreferencesIndex } from './PreferencesIndex';
import { PreferencesPage } from './PreferencesPage';
import { ShortcutsSection } from './ShortcutsSection';

// ── Types ─────────────────────────────────────────────────────────────

type PreferencesDialogProps = {
    open: boolean;
    onClose: () => void;
    /** Section to show each time the dialog opens; absent keeps the section the user last viewed. */
    requestedSection?: PreferencesSection;
};

const NAV_ITEMS: { id: PreferencesSection; label: string }[] = [
    { id: 'general', label: 'General' },
    { id: 'appearance', label: 'Appearance' },
    { id: 'audio', label: 'Audio' },
    { id: 'midi', label: 'MIDI' },
    { id: 'ai', label: 'AI' },
    { id: 'shortcuts', label: SHORTCUT_PREFERENCES_LABELS.section },
    { id: 'privacy', label: 'Privacy' },
];

/**
 * Panel placement is part of Appearance and the processing profile is part of Audio. Requests for `layout` and
 * `performance` still have to reach them.
 */
function pageFor(section: PreferencesSection): PreferencesSection {
    if (section === 'layout') {
        return 'appearance';
    }
    return section === 'performance' ? 'audio' : section;
}

/** The dialog opens on the chosen page's row, or on the select that stands in for the rows when they are hidden. */
function focusCurrentSection(event: Event): void {
    const dialog = event.currentTarget;
    if (!(dialog instanceof HTMLElement)) {
        return;
    }
    event.preventDefault();
    const row = dialog.querySelector<HTMLElement>('[aria-current="page"]');
    row?.focus();
    if (document.activeElement !== row) {
        dialog.querySelector('select')?.focus();
    }
}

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
            setSection(pageFor(requestedSection));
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
            <DialogContent
                size="workspace"
                showCloseButton={false}
                className="@container"
                onOpenAutoFocus={focusCurrentSection}
            >
                <Row align="stretch" className="h-full min-h-0 overflow-hidden @max-[640px]:flex-col">
                    <PreferencesIndex items={NAV_ITEMS} current={section} onSelect={setSection} />

                    {section === 'general' ? <GeneralSection prefs={prefs} update={update} /> : null}
                    {section === 'appearance' ? <AppearanceSection prefs={prefs} update={update} /> : null}
                    {section === 'audio' ? <AudioSection prefs={prefs} update={update} /> : null}
                    {section === 'midi' ? <MidiSection prefs={prefs} update={update} /> : null}
                    {section === 'ai' ? <AiSection /> : null}
                    {section === 'shortcuts' ? <ShortcutsSection /> : null}
                    {section === 'privacy' ? <PrivacySection /> : null}
                </Row>
                <DialogClose asChild>
                    <Button variant="ghost" size="icon-sm" aria-label="Close" className="absolute top-[19px] right-4">
                        <XIcon className="size-4" />
                    </Button>
                </DialogClose>
            </DialogContent>
        </Dialog>
    );
};

// ── Audio ────────────────────────────────────────────────────────────

const AudioSection = ({ prefs, update }: SectionProps): ReactElement => (
    <PreferencesPage title="Audio">
        <OutputLatencySection />
        {/* One wrapper, so that the groups are siblings and draw their own spacing. */}
        <div>
            <AudioDevicePicker />
            <PerformanceSection prefs={prefs} update={update} />
            <PluginScanSettings />
        </div>
    </PreferencesPage>
);
