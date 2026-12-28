import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readGrandBouleRadiationBindings } from './grandBouleRadiationBindings';

const views = join(process.cwd(), 'src/modules/GrandBoule/presentations/views');
const sources = {
    sections: readFileSync(join(views, 'GrandBoulePanelSections.tsx'), 'utf8'),
    panel: readFileSync(join(views, 'GrandBoulePanel.tsx'), 'utf8'),
};

describe('Grand Boule Lid range attribution', () => {
    it('reads the displayed parameter from the radiation card', () => {
        const bindings = readGrandBouleRadiationBindings(sources);
        expect([...bindings.values()]).toStrictEqual(['lidPosition']);
        expect(sources.sections.slice([...bindings.keys()][0]!)).toMatch(
            /^<Knob\s+value=\{panel\.config\.lidPosition\}/
        );
    });

    it.each([
        ['duplicate value', 'value={panel.config.lidPosition}', 'value={panel.config.lidPosition} value={other}'],
        ['spread', 'value={panel.config.lidPosition}', '{...other} value={panel.config.lidPosition}'],
        ['wrong parameter', 'value={panel.config.lidPosition}', 'value={panel.config.micPosition}'],
        ['nonliteral minimum', 'min={0}', 'min={other}'],
        ['nonliteral maximum', 'max={1}', 'max={other}'],
        ['disconnected value', 'value={panel.config.lidPosition}', 'value={other.config.lidPosition}'],
    ])('rejects %s', (_name, before, after) => {
        const sections = sources.sections.replace(/(<Knob\s+value=\{panel\.config\.lidPosition\}[\s\S]*?\/>)/, (knob) =>
            knob.replace(before, after)
        );
        expect(sections).not.toBe(sources.sections);
        expect([...readGrandBouleRadiationBindings({ ...sources, sections }).values()]).toStrictEqual([]);
    });

    it('rejects ambiguous or disconnected cards', () => {
        const sections = sources.sections.replace(
            'label="Lid position"',
            'label="Lid position" /><Knob label="Lid position"'
        );
        const panel = sources.panel.replace(
            '<GrandBouleRadiationCard panel={panel} />',
            '<GrandBouleRadiationCard panel={other} />'
        );
        expect(sections).not.toBe(sources.sections);
        expect(panel).not.toBe(sources.panel);
        expect([...readGrandBouleRadiationBindings({ ...sources, sections }).values()]).toStrictEqual([]);
        expect([...readGrandBouleRadiationBindings({ ...sources, panel }).values()]).toStrictEqual([]);
    });
});
