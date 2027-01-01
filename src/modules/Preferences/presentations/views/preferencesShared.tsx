/**
 * Shared presentational primitives used across all preferences sections.
 */
import { type ReactElement } from 'react';

import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { DawSettingGroup, DawSettingRow } from '#/components/daw/DawSettingRow';
import { Stack } from '#/components/layout';
import { Switch } from '#/components/ui/switch';

// ── FieldGroup ────────────────────────────────────────────────────────

export const FieldGroup = ({ label, children }: { label: string; children: React.ReactNode }): ReactElement => (
    <Stack as="section" gap={1.5}>
        <label className="block">
            <DawEyebrowLabel size="sm" className="text-foreground">
                {label}
            </DawEyebrowLabel>
        </label>
        {children}
    </Stack>
);

// ── Rows ──────────────────────────────────────────────────────────────

export { DawSettingGroup as SettingGroup, DawSettingRow as SettingRow };

// ── ToggleRow ─────────────────────────────────────────────────────────

export const ToggleRow = ({
    label,
    value,
    onChange,
}: {
    label: string;
    value: boolean;
    onChange: (v: boolean) => void;
}): ReactElement => (
    <DawSettingRow label={label}>
        <Switch checked={value} onCheckedChange={onChange} aria-label={label} />
    </DawSettingRow>
);
