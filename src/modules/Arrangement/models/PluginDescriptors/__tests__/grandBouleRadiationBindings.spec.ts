import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readGrandBouleRadiationBindings } from './grandBouleRadiationBindings';

const views = join(process.cwd(), 'src/modules/GrandBoule/presentations/views');
const sources = {
    sections: readFileSync(join(views, 'GrandBoulePanelSections.tsx'), 'utf8'),
    panel: readFileSync(join(views, 'GrandBoulePanel.tsx'), 'utf8'),
    hook: readFileSync(join(views, 'useGrandBoulePanel.ts'), 'utf8'),
    actions: readFileSync(join(views, 'grandBoulePanelActions.ts'), 'utf8'),
    primitives: readFileSync(join(views, 'GrandBouleSectionPrimitives.tsx'), 'utf8'),
};

describe('Grand Boule radiation knob bindings', () => {
    it('follows the rendered knob through the panel actions to the radiation parameter', () => {
        const bindings = readGrandBouleRadiationBindings(sources);
        expect([...bindings.values()]).toStrictEqual(['lidPosition']);
        const start = [...bindings.keys()][0]!;
        expect(sources.sections.slice(start)).toMatch(/^<Knob\s+value=\{panel\.config\.lidPosition\}/);
    });

    it('rejects a knob wired to the microphone action', () => {
        const sections = sources.sections.replace(
            'onChange={panel.actions.setLidPosition}',
            'onChange={panel.actions.setMicPosition}'
        );
        expect(sections).not.toBe(sources.sections);
        expect([...readGrandBouleRadiationBindings({ ...sources, sections }).values()]).toStrictEqual([]);
    });

    it('rejects a callback writing a different parameter or use case', () => {
        const actions = sources.actions.replace("paramId: 'lidPosition'", "paramId: 'micPosition'");
        expect(actions).not.toBe(sources.actions);
        expect([...readGrandBouleRadiationBindings({ ...sources, actions }).values()]).toStrictEqual([]);
        const wrongAction = sources.actions.replace(
            'setLidPosition: (value: number, isTransient?: boolean) =>\n            setGrandBouleRadiationParam(',
            'setLidPosition: (value: number, isTransient?: boolean) =>\n            anotherAction('
        );
        expect(wrongAction).not.toBe(sources.actions);
        expect([...readGrandBouleRadiationBindings({ ...sources, actions: wrongAction }).values()]).toStrictEqual([]);
    });

    it('rejects an editor action that overrides the voice action', () => {
        const actions = sources.actions.replace(
            'setSustain: (position: number)',
            'setLidPosition: () => {}, setSustain: (position: number)'
        );
        expect(actions).not.toBe(sources.actions);
        expect([...readGrandBouleRadiationBindings({ ...sources, actions }).values()]).toStrictEqual([]);
    });

    it.each([
        'const useGrandBoulePanel = otherHook;',
        'const { useGrandBoulePanel } = otherHooks;',
        'function nested(useGrandBoulePanel: unknown) {}',
        'try {} catch (useGrandBoulePanel) {}',
        'const { nested: { GrandBouleRadiationCard } } = otherCards;',
        'function nested(panel: unknown) {}',
    ])('rejects a shadow in the panel owner: %s', (shadow) => {
        const panel = sources.panel.replace(
            '    const panel = useGrandBoulePanel',
            '    ' + shadow + '\n    const panel = useGrandBoulePanel'
        );
        expect(panel).not.toBe(sources.panel);
        expect([...readGrandBouleRadiationBindings({ ...sources, panel }).values()]).toStrictEqual([]);
    });

    it('rejects a nested actions binding in the hook', () => {
        const hook = sources.hook.replace(
            '    const actions = createGrandBoulePanelActions(',
            '    function nested({ actions }: Other) {}\n    const actions = createGrandBoulePanelActions('
        );
        expect(hook).not.toBe(sources.hook);
        expect([...readGrandBouleRadiationBindings({ ...sources, hook }).values()]).toStrictEqual([]);
    });

    it('rejects a quoted editor key that overrides the voice action', () => {
        const actions = sources.actions.replace(
            'setSustain: (position: number)',
            "'setLidPosition': () => {}, setSustain: (position: number)"
        );
        expect(actions).not.toBe(sources.actions);
        expect([...readGrandBouleRadiationBindings({ ...sources, actions }).values()]).toStrictEqual([]);
    });

    it.each([
        ['panel', './useGrandBoulePanel'],
        ['panel', './GrandBoulePanelSections'],
        ['sections', './GrandBouleSectionPrimitives'],
        ['hook', './grandBoulePanelActions'],
        ['actions', '../../useCases/setGrandBouleRadiationParam'],
        ['primitives', '#/components/daw/RotaryKnob'],
    ] as const)('rejects an unrelated import in %s from %s', (file, module) => {
        const changed = sources[file].replace("'" + module + "'", "'./unrelated'");
        expect(changed).not.toBe(sources[file]);
        expect([...readGrandBouleRadiationBindings({ ...sources, [file]: changed }).values()]).toStrictEqual([]);
    });

    it('rejects an action assignment found only in an uncalled function', () => {
        const hook = sources.hook
            .replace('const actions = createGrandBoulePanelActions(', 'const actions = otherActions(')
            .replace(
                '    return {',
                '    function unused() { const actions = createGrandBoulePanelActions({}); }\n    return {'
            );
        expect(hook).not.toBe(sources.hook);
        expect([...readGrandBouleRadiationBindings({ ...sources, hook }).values()]).toStrictEqual([]);
    });

    it('rejects a factory imported from an unrelated module', () => {
        const hook = sources.hook.replace("'./grandBoulePanelActions'", "'./unrelatedActions'");
        expect(hook).not.toBe(sources.hook);
        expect([...readGrandBouleRadiationBindings({ ...sources, hook }).values()]).toStrictEqual([]);
    });

    it('rejects a disconnected card, action factory, or knob wrapper', () => {
        const panel = sources.panel.replace(
            '<GrandBouleRadiationCard panel={panel} />',
            '<GrandBouleRadiationCard panel={otherPanel} />'
        );
        const hook = sources.hook.replace(
            'const actions = createGrandBoulePanelActions(',
            'const actions = otherActions('
        );
        const primitives = sources.primitives.replace('onChange={onChange}', 'onChange={otherChange}');
        expect(panel).not.toBe(sources.panel);
        expect(hook).not.toBe(sources.hook);
        expect(primitives).not.toBe(sources.primitives);
        for (const changed of [
            { ...sources, panel },
            { ...sources, hook },
            { ...sources, primitives },
        ]) {
            expect([...readGrandBouleRadiationBindings(changed).values()]).toStrictEqual([]);
        }
    });
});
