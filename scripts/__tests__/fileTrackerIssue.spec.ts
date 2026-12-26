import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import * as fileTrackerIssue from '../fileTrackerIssue';
import {
    composeIssueTitle,
    defaultNativeStatusForTemplate,
    isDescriptiveLabel,
    parseCliArgs,
    parseIssueForm,
    ghIssueCreateArgs,
    readFields,
    renderIssueSubmission,
    resolveTemplatePath,
    runCli,
    spawnGh,
    titleSubject,
    type IssueForm,
    type IssueSubmission,
} from '../fileTrackerIssue';

import { withRecordingGh } from './helpers/recordingGh.ts';

const templates = join(process.cwd(), '.github/ISSUE_TEMPLATE');

function load(name: string): string {
    return readFileSync(join(templates, name), 'utf8');
}

describe('parseIssueForm', () => {
    it('carries only descriptive labels: tracking on Backlog forms, none of the retired workflow labels', () => {
        for (const name of ['audit.yml', 'epic.yml', 'change_plan.yml', 'inventory.yml', 'research.yml', 'spec.yml']) {
            expect(parseIssueForm(load(name)).labels).toContain('tracking');
        }
        for (const name of ['bug_report.yml', 'feature_request.yml', 'task.yml']) {
            expect(parseIssueForm(load(name)).labels).not.toContain('tracking');
        }
        expect(parseIssueForm(load('change_plan.yml')).labels).toEqual(['maintenance', 'tracking']);
        for (const file of readdirSync(templates).filter((entry) => entry.endsWith('.yml') && entry !== 'config.yml')) {
            const labels = parseIssueForm(load(file)).labels;
            expect(labels.filter((label) => label.startsWith('status:') || label.startsWith('project:'))).toEqual([]);
        }
    });

    it('keeps markdown blocks out of fillable fields', () => {
        const form = parseIssueForm(load('spec.yml'));
        expect(form.titlePrefix).toBe('spec(scope): ');
        expect(form.labels).toEqual(['tracking']);
        expect(form.fields.map((field) => field.id)).toEqual([
            'scope',
            'priority',
            'intent',
            'requirements',
            'boundary',
            'sources',
        ]);
        expect(form.fields.every((field) => field.type !== 'markdown')).toBe(true);
    });

    it('captures the Epic operating-loop default', () => {
        const loop = parseIssueForm(load('epic.yml')).fields.find((field) => field.id === 'operating_loop');
        expect(loop?.required).toBe(true);
        expect(loop?.defaultValue).toMatch(/^1\. Read this epic and every authority\./);
        expect(loop?.defaultValue).toContain('and ownership');
    });
});

describe('isDescriptiveLabel', () => {
    it('accepts descriptive labels and rejects workflow, priority, tracking, and empty labels', () => {
        for (const label of ['bug', 'enhancement', 'epic', 'maintenance', 'test-gap', 'documentation', 'security']) {
            expect(isDescriptiveLabel(label), label).toBe(true);
        }
        for (const label of [
            '',
            '   ',
            'tracking',
            'needs-evidence',
            'priority:P0',
            'priority:P1',
            'priority:P2',
            'priority:P3',
            'status:ready',
            'project:features',
            'ci:approved',
            'TRACKING',
            'Priority:P2',
        ]) {
            expect(isDescriptiveLabel(label), label).toBe(false);
        }
    });
});

describe('renderIssueSubmission', () => {
    it('emits GitHub form headings and skips instruction markdown', () => {
        const submission = renderIssueSubmission(parseIssueForm(load('spec.yml')), {
            title: 'mixer: mute groups',
            fields: {
                scope: 'arrangement',
                priority: 'P1',
                intent: 'Mute groups exist for the mixer operator.',
                requirements:
                    '### AC-001\n- When: always\n- Then: mute MUST apply to the group\n- Verify with: pnpm test:run x',
            },
            labels: ['enhancement'],
        });

        expect(submission.title).toBe('spec(arrangement): mixer: mute groups');
        expect(submission.labels).toEqual(['tracking', 'priority:P1', 'enhancement']);
        expect(submission.body).toContain('### Intent\n\nMute groups exist for the mixer operator.');
        expect(submission.body).toContain('### Boundary\n\n_No response_');
        expect(submission.body).not.toContain('Secrets stay in');
        expect(submission.body).not.toContain('File when every blocking choice');
    });

    it('requires a descriptive label for generic forms without a default descriptive label', () => {
        for (const name of ['task.yml', 'spec.yml', 'research.yml', 'audit.yml', 'inventory.yml']) {
            const form = parseIssueForm(load(name));
            const scope = form.fields.find((field) => field.id === 'scope')?.options?.[0] ?? 'ai';
            expect(
                () => renderIssueSubmission(form, { title: 'subject', fields: minimalFields(form, scope) }),
                name
            ).toThrow(/descriptive label/);
        }
    });

    it('refuses when only non-descriptive labels are passed', () => {
        const form = parseIssueForm(load('task.yml'));
        expect(() =>
            renderIssueSubmission(form, {
                title: 'subject',
                fields: minimalFields(form, 'ai'),
                labels: ['tracking', 'needs-evidence', 'priority:P3'],
            })
        ).toThrow(/descriptive label/);
    });

    it('refuses forbidden status, project, and ci labels even alongside a descriptive label', () => {
        const form = parseIssueForm(load('task.yml'));
        for (const forbidden of ['status:ready', 'project:features', 'ci:approved', 'STATUS:active']) {
            expect(
                () =>
                    renderIssueSubmission(form, {
                        title: 'subject',
                        fields: minimalFields(form, 'ai'),
                        labels: ['test-gap', forbidden],
                    }),
                forbidden
            ).toThrow(/label is not allowed when filing issues/);
        }
    });

    it('accepts task with a descriptive label and deduplicates labels case-insensitively', () => {
        const form = parseIssueForm(load('task.yml'));
        const submission = renderIssueSubmission(form, {
            title: 'subject',
            fields: minimalFields(form, 'ai'),
            labels: ['test-gap', 'TEST-GAP', 'maintenance'],
        });
        expect(submission.labels).toEqual(['priority:P0', 'test-gap', 'maintenance']);
    });

    it('accepts forms with default descriptive labels without extra --label flags', () => {
        const changePlan = renderIssueSubmission(parseIssueForm(load('change_plan.yml')), {
            title: 'refactor build',
            fields: minimalFields(parseIssueForm(load('change_plan.yml')), 'build'),
        });
        expect(changePlan.labels).toEqual(['maintenance', 'tracking', 'priority:P0']);
        const bug = renderIssueSubmission(parseIssueForm(load('bug_report.yml')), {
            title: 'fix crash',
            fields: minimalFields(parseIssueForm(load('bug_report.yml')), 'ai'),
        });
        expect(bug.labels).toEqual(['bug', 'priority:P0']);
        const feature = renderIssueSubmission(parseIssueForm(load('feature_request.yml')), {
            title: 'add knob',
            fields: minimalFields(parseIssueForm(load('feature_request.yml')), 'ai'),
        });
        expect(feature.labels).toEqual(['enhancement', 'priority:P1']);
        const epic = renderIssueSubmission(parseIssueForm(load('epic.yml')), {
            title: 'feat(epic): native plugins',
            fields: {
                priority: 'P0',
                objective: 'Ship native plugin hosting.',
                completion: 'A hosted plugin processes audio.',
                authorities: 'ADR 0021.',
                stops: 'None.',
            },
        });
        expect(epic.labels).toEqual(['epic', 'tracking', 'priority:P0']);
    });

    it('uses the Epic operating-loop default when omitted', () => {
        const submission = renderIssueSubmission(parseIssueForm(load('epic.yml')), {
            title: 'feat(epic): native plugins',
            fields: {
                priority: 'P2',
                objective: 'Ship native plugin hosting.',
                completion: 'A hosted plugin processes audio.',
                authorities: 'ADR 0021.',
                stops: 'None.',
            },
        });
        expect(submission.body).toContain('### Operating loop\n\n1. Read this epic and every authority.');
        expect(submission.labels).toEqual(['epic', 'tracking', 'priority:P2']);
    });

    it('accepts the Bug scope token without the parenthetical', () => {
        const submission = renderIssueSubmission(parseIssueForm(load('bug_report.yml')), {
            title: 'csp ipv6',
            fields: {
                scope: 'security',
                priority: 'P0',
                description: 'connect-src drops IPv6 literals.',
                reproduction: '1. Load\n2. Observe',
            },
        });
        expect(submission.body).toContain('### Subsystem\n\nsecurity (CSP, sandbox, memory safety)');
        expect(submission.labels).toEqual(['bug', 'priority:P0']);
        expect(submission.title).toBe('fix(security): csp ipv6');
    });

    it('accepts the Bug ai token against ai / airuntime', () => {
        const submission = renderIssueSubmission(parseIssueForm(load('bug_report.yml')), {
            title: 'ai: stream abort',
            fields: {
                scope: 'ai',
                priority: 'P2',
                description: 'stream abort drops the last token.',
                reproduction: '1. Prompt\n2. Abort',
            },
        });
        expect(submission.body).toContain('### Subsystem\n\nai / airuntime (AI agentic tools, proposals, streaming)');
    });

    it('accepts slash aliases after the first scope token', () => {
        const form = parseIssueForm(load('bug_report.yml'));
        for (const [token, expected] of [
            ['ui', 'workspace-shell / ui (Presentation components, mixer, piano roll)'],
            ['airuntime', 'ai / airuntime (AI agentic tools, proposals, streaming)'],
            ['ci', 'build / ci (TypeScript, Rust, WASM, bundling)'],
            ['knead', 'yeast / bacteria / knead / levain / crumbs (Instruments & processors)'],
        ] as const) {
            const submission = renderIssueSubmission(form, {
                title: `fix(${token}): probe`,
                fields: {
                    scope: token,
                    priority: 'P2',
                    description: 'd',
                    reproduction: '1',
                },
            });
            expect(submission.body).toContain(`### Subsystem\n\n${expected}`);
        }
    });

    it('refuses fields the form does not define, naming each unknown key', () => {
        expect(() =>
            renderIssueSubmission(parseIssueForm(load('epic.yml')), {
                title: 'feat(epic): native plugins',
                fields: {
                    scope: 'plugins',
                    priority: 'P2',
                    objective: 'o',
                    completion: 'c',
                    authorities: 'a',
                    stops: 's',
                    sumary: 'typo',
                },
            })
        ).toThrow('unknown field for this form: scope, sumary');
    });

    it('rejects a missing required field', () => {
        expect(() =>
            renderIssueSubmission(parseIssueForm(load('feature_request.yml')), {
                title: 'meter color',
                fields: { scope: 'workspace-shell / ui', priority: 'P3' },
            })
        ).toThrow(/intent/);
    });
});

const SCOPE_TEMPLATES = [
    ['audit.yml', 'audit'],
    ['bug_report.yml', 'fix'],
    ['change_plan.yml', 'change'],
    ['feature_request.yml', 'feat'],
    ['inventory.yml', 'inventory'],
    ['research.yml', 'research'],
    ['spec.yml', 'spec'],
    ['task.yml', 'task'],
] as const;

const AI_FULL_LABEL = 'ai / airuntime (AI agentic tools, proposals, streaming)';
const ARRANGEMENT_FULL_LABEL = 'arrangement (Timeline, clips, automation, composition)';

const SUBSYSTEM_KEYS: Record<string, string> = {
    'audio-engine': 'audio-engine',
    'audio-engine (Realtime scheduling, offline render, buffers)': 'audio-engine',
    'audio-engine (Realtime scheduling, offline render, backends)': 'audio-engine',
    'daw-dsp': 'daw-dsp',
    'daw-dsp (Synthesizers, filters, delay, reverbs, saturation)': 'daw-dsp',
    'daw-dsp (Synthesizers, modular DSP, audio effects)': 'daw-dsp',
    electron: 'electron',
    'electron (Desktop shell, IPC, window management, native addon)': 'electron',
    'electron (Desktop shell, IPC, window management)': 'electron',
    native: 'native',
    'native (crates/sourdaw-native, audio backends)': 'native',
    'native (Rust native addons, platform audio device layers)': 'native',
    'plugin-host': 'plugin-host',
    'plugin-host (CLAP/VST3 hosting, scanning, isolation)': 'plugin-host',
    midi: 'midi',
    'midi (MPE, MIDI 2.0, routing, clock sync)': 'midi',
    'midi (MPE, MIDI 2.0, controller mapping)': 'midi',
    arrangement: 'arrangement',
    'arrangement (Timeline, clips, tracks, automation, transport)': 'arrangement',
    [ARRANGEMENT_FULL_LABEL]: 'arrangement',
    transport: 'transport',
    'yeast / bacteria / knead / levain / crumbs / grinder / grand-boule / fermenter': 'yeast',
    'yeast / bacteria / knead / levain / crumbs (Instruments & processors)': 'yeast',
    ai: 'ai',
    [AI_FULL_LABEL]: 'ai',
    'ai / airuntime (AI agentic workflows & tooling)': 'ai',
    'workspace-shell / ui': 'workspace-shell',
    'workspace-shell / ui (Presentation components, mixer, piano roll)': 'workspace-shell',
    'workspace-shell / ui (Presentation components, mixer, meters)': 'workspace-shell',
    security: 'security',
    'security (CSP, sandbox, memory safety)': 'security',
    build: 'build',
    'build / ci (TypeScript, Rust, WASM, bundling)': 'build',
    'build (Tooling, build scripts, packaging)': 'build',
    'cross-cutting': 'cross-cutting',
};

function expectedKey(option: string): string {
    const key = SUBSYSTEM_KEYS[option];
    if (key === undefined) {
        throw new Error(`Subsystem option missing from the expected-key table: ${option}`);
    }
    return key;
}

function minimalFields(form: IssueForm, scope: string): Record<string, string> {
    const fields: Record<string, string> = { scope };
    for (const field of form.fields) {
        if (field.required && field.id !== 'scope') {
            fields[field.id] = field.options?.[0] ?? 'x';
        }
    }
    return fields;
}

describe('renderIssueSubmission title scope', () => {
    it('lists every Subsystem option of every template in the expected-key table', () => {
        const unlisted = SCOPE_TEMPLATES.flatMap(([name]) => {
            const options = parseIssueForm(load(name)).fields.find((field) => field.id === 'scope')?.options ?? [];
            return options.filter((option) => SUBSYSTEM_KEYS[option] === undefined);
        });
        expect(unlisted).toEqual([]);
    });

    for (const [name, type] of SCOPE_TEMPLATES) {
        it(`titles ${name} from the Subsystem key for every whole option label`, () => {
            const form = parseIssueForm(load(name));
            const options = form.fields.find((field) => field.id === 'scope')?.options ?? [];
            expect(options.length).toBeGreaterThan(0);
            const titles = options.map(
                (option) =>
                    renderIssueSubmission(form, {
                        title: 'subject',
                        fields: minimalFields(form, option),
                        labels: ['maintenance'],
                    }).title
            );
            expect(titles).toEqual(options.map((option) => `${type}(${expectedKey(option)}): subject`));
        });
    }

    it('derives the key from a scope given without its parenthetical', () => {
        const form = parseIssueForm(load('bug_report.yml'));
        for (const scope of ['ai / airuntime', AI_FULL_LABEL]) {
            expect(
                renderIssueSubmission(form, { title: 'stream abort', fields: minimalFields(form, scope) }).title
            ).toBe('fix(ai): stream abort');
        }
    });

    it('strips a leading subject prefix that repeats the caller scope text or the key', () => {
        const form = parseIssueForm(load('bug_report.yml'));
        const rows = [
            ['ai / airuntime', 'ai / airuntime: stream abort'],
            [AI_FULL_LABEL, `${AI_FULL_LABEL}: stream abort`],
            [AI_FULL_LABEL, 'ai: stream abort'],
        ] as const;
        const titles = rows.map(
            ([scope, title]) => renderIssueSubmission(form, { title, fields: minimalFields(form, scope) }).title
        );
        expect(titles).toEqual(['fix(ai): stream abort', 'fix(ai): stream abort', 'fix(ai): stream abort']);
    });

    it('keeps a typed-looking remainder behind a caller scope prefix as the subject', () => {
        const form = parseIssueForm(load('bug_report.yml'));
        expect(
            renderIssueSubmission(form, {
                title: 'ai: feat(parser): drops tokens',
                fields: minimalFields(form, 'ai'),
            }).title
        ).toBe('fix(ai): feat(parser): drops tokens');
    });

    it('strips a repeated scope prefix from the subject only once', () => {
        const form = parseIssueForm(load('bug_report.yml'));
        expect(renderIssueSubmission(form, { title: 'ai: ai: x', fields: minimalFields(form, 'ai') }).title).toBe(
            'fix(ai): ai: x'
        );
    });

    it('keeps an alias token as the caller chose it', () => {
        const form = parseIssueForm(load('bug_report.yml'));
        expect(renderIssueSubmission(form, { title: 'clip drift', fields: minimalFields(form, 'knead') }).title).toBe(
            'fix(knead): clip drift'
        );
    });

    it('passes a full type(scope) title through untouched', () => {
        const aiForm = parseIssueForm(load('bug_report.yml'));
        expect(
            renderIssueSubmission(aiForm, {
                title: 'fix(ai / airuntime): x',
                fields: minimalFields(aiForm, AI_FULL_LABEL),
            }).title
        ).toBe('fix(ai / airuntime): x');
        const featureForm = parseIssueForm(load('feature_request.yml'));
        const whole = `feat(${ARRANGEMENT_FULL_LABEL}): x`;
        expect(
            renderIssueSubmission(featureForm, {
                title: whole,
                fields: minimalFields(featureForm, ARRANGEMENT_FULL_LABEL),
            }).title
        ).toBe(whole);
    });

    it('replaces a literal (scope) with the key', () => {
        const form = parseIssueForm(load('bug_report.yml'));
        expect(
            renderIssueSubmission(form, { title: 'fix(scope): x', fields: minimalFields(form, AI_FULL_LABEL) }).title
        ).toBe('fix(ai): x');
    });

    it('strips a leading key from the subject', () => {
        const form = parseIssueForm(load('feature_request.yml'));
        expect(
            renderIssueSubmission(form, {
                title: 'arrangement: mute groups',
                fields: minimalFields(form, ARRANGEMENT_FULL_LABEL),
            }).title
        ).toBe('feat(arrangement): mute groups');
    });
});

describe('composeIssueTitle', () => {
    it('substitutes a scope carrying replacement patterns literally', () => {
        expect(composeIssueTitle('fix(scope): ', 'probe', 'a$&b')).toBe('fix(a$&b): probe');
        expect(composeIssueTitle('fix(scope): ', 'probe', "a$'b$`c")).toBe("fix(a$'b$`c): probe");
        expect(composeIssueTitle('fix(scope): ', 'fix(scope): probe', 'a$&b')).toBe('fix(a$&b): probe');
    });

    it('does not double the form prefix', () => {
        expect(composeIssueTitle('spec(scope): ', 'spec(scope): mixer: mute', 'arrangement')).toBe(
            'spec(arrangement): mixer: mute'
        );
    });

    it('keeps an already conventional title', () => {
        expect(composeIssueTitle('spec(scope): ', 'spec(arrangement): mixer')).toBe('spec(arrangement): mixer');
    });

    it('does not double prefix when scope contains parentheses', () => {
        const ciScope = 'build / ci (TypeScript, Rust, WASM, bundling)';
        const ciTitle = `fix(${ciScope}): Subject`;
        expect(composeIssueTitle('fix(scope): ', ciTitle, ciScope)).toBe(ciTitle);
        expect(titleSubject(ciTitle)).toBe('Subject');

        const arrangementScope = 'arrangement (Timeline, clips, tracks, automation, transport)';
        const arrangementTitle = `spec(${arrangementScope}): Subject`;
        expect(composeIssueTitle('spec(scope): ', arrangementTitle, arrangementScope)).toBe(arrangementTitle);
        expect(titleSubject(arrangementTitle)).toBe('Subject');
    });

    it('interpolates the selected scope into the prefix', () => {
        expect(composeIssueTitle('spec(scope): ', 'mute groups', 'arrangement')).toBe('spec(arrangement): mute groups');
        expect(composeIssueTitle('spec(scope): ', 'arrangement: mute groups', 'arrangement')).toBe(
            'spec(arrangement): mute groups'
        );
    });
});

describe('resolveTemplatePath', () => {
    it('maps aliases onto form files', () => {
        expect(resolveTemplatePath(templates, 'bug')).toBe(join(templates, 'bug_report.yml'));
        expect(resolveTemplatePath(templates, 'feature')).toBe(join(templates, 'feature_request.yml'));
        expect(resolveTemplatePath(templates, 'change-plan')).toBe(join(templates, 'change_plan.yml'));
    });

    it('returns the canonical form path for supported case variants', () => {
        expect(resolveTemplatePath(templates, 'BUG_REPORT')).toBe(join(templates, 'bug_report.yml'));
        expect(resolveTemplatePath(templates, 'CHANGE_PLAN')).toBe(join(templates, 'change_plan.yml'));
        expect(resolveTemplatePath(templates, 'CHANGE-PLAN')).toBe(join(templates, 'change_plan.yml'));
    });
});

describe('readFields', () => {
    it('parses inline JSON and coerces numbers', () => {
        expect(readFields('{"parent_spec":2037,"priority":"P1"}')).toEqual({
            parent_spec: '2037',
            priority: 'P1',
        });
    });

    it('reads a JSON file path', () => {
        const dir = mkdtempSync(join(tmpdir(), 'issue-file-'));
        const path = join(dir, 'fields.json');
        writeFileSync(path, '{"scope":"security"}');
        expect(readFields(path)).toEqual({ scope: 'security' });
    });
});

describe('renderIssueSubmission title', () => {
    it('rejects a blank title', () => {
        expect(() =>
            renderIssueSubmission(parseIssueForm(load('spec.yml')), {
                title: '   ',
                fields: { scope: 'arrangement', priority: 'P2', intent: 'i', requirements: 'r' },
            })
        ).toThrow(/title is empty/);
    });

    it('rejects a type(scope) prefix with no subject', () => {
        expect(() =>
            renderIssueSubmission(parseIssueForm(load('spec.yml')), {
                title: 'spec(scope): ',
                fields: { scope: 'arrangement', priority: 'P2', intent: 'i', requirements: 'r' },
            })
        ).toThrow(/title is empty/);
    });

    it('rejects an invalid dropdown value', () => {
        expect(() =>
            renderIssueSubmission(parseIssueForm(load('spec.yml')), {
                title: 'mixer',
                fields: { scope: 'arrangement', priority: 'P9', intent: 'i', requirements: 'r' },
            })
        ).toThrow(/invalid priority/);
    });
});

describe('research options field', () => {
    it('does not treat Options comparison as a dropdown', () => {
        const field = parseIssueForm(load('research.yml')).fields.find((entry) => entry.id === 'options');
        expect(field?.type).toBe('textarea');
        expect(field?.options).toBeUndefined();
    });
});

describe('ghIssueCreateArgs', () => {
    const submission: IssueSubmission = {
        title: 'spec(scope): mixer',
        body: '### Intent\n\nDone.\n',
        labels: ['tracking', 'priority:P1'],
    };

    const labelledArgs = [
        'issue',
        'create',
        '--repo',
        'jcosta33/sourdaw',
        '--title',
        'spec(scope): mixer',
        '--body',
        submission.body,
        '--label',
        'tracking',
        '--label',
        'priority:P1',
    ];

    it('passes title, body, and each label', () => {
        expect(ghIssueCreateArgs(submission)).toEqual(labelledArgs);
    });

    it('adds nothing when no metadata is given', () => {
        expect(ghIssueCreateArgs(submission, {})).toEqual(labelledArgs);
    });

    it('adds nothing for an empty milestone', () => {
        expect(ghIssueCreateArgs(submission, { milestone: '' })).toEqual(labelledArgs);
    });

    it('appends the milestone alone', () => {
        expect(ghIssueCreateArgs(submission, { milestone: 'v1.2' })).toEqual([...labelledArgs, '--milestone', 'v1.2']);
    });

    it('never passes a project flag or a workflow-status label', () => {
        const args = ghIssueCreateArgs(submission, { milestone: 'v1.2' });
        expect(args).not.toContain('--project');
        expect(args.some((arg) => arg.startsWith('status:') || arg.startsWith('project:'))).toBe(false);
    });

    it('leaves no project-routing surface exported', () => {
        expect(Object.keys(fileTrackerIssue).filter((name) => /project/i.test(name))).toEqual([]);
    });
});

describe('parseCliArgs', () => {
    const base = ['spec', '--title', 'mixer: mute groups', '--fields', '{"scope":"arrangement"}'];

    it('reads repeatable --label values', () => {
        const parsed = parseCliArgs([...base, '--label', 'test-gap', '--label', 'maintenance']);
        expect(parsed.labels).toEqual(['test-gap', 'maintenance']);
    });

    it('rejects --label with missing, empty, or flag values', () => {
        expect(() => parseCliArgs([...base, '--label'])).toThrow(/missing value for --label/);
        expect(() => parseCliArgs([...base, '--label', '   '])).toThrow(/--label is empty/);
        expect(() => parseCliArgs([...base, '--label', '--create'])).toThrow(
            /missing value for --label: --create is an option, not a value/
        );
    });

    it('returns empty labels array on --help and when omitted', () => {
        expect(parseCliArgs(['--help']).labels).toEqual([]);
        expect(parseCliArgs(base).labels).toEqual([]);
    });

    it('leaves milestone unset when the flag is absent', () => {
        const parsed = parseCliArgs([...base, '--create']);
        expect(parsed.create).toBe(true);
        expect(parsed.milestone).toBeUndefined();
    });

    /**
     * Without `--create` the run is a preview. Filing is irreversible on a public tracker, so the
     * default has to be pinned: a `create` that defaults to true turns every preview into a write.
     */
    it('stays a dry run without --create', () => {
        expect(parseCliArgs(base).create).toBe(false);
    });

    it('reads a milestone title', () => {
        expect(parseCliArgs([...base, '--milestone', 'Editor Groundwork']).milestone).toBe('Editor Groundwork');
        expect(parseCliArgs([...base, '--milestone', 'v1.2']).milestone).toBe('v1.2');
    });

    it('reads the milestone alongside --create', () => {
        const parsed = parseCliArgs([...base, '--milestone', 'Editor Groundwork', '--create']);
        expect(parsed.milestone).toBe('Editor Groundwork');
        expect(parsed.create).toBe(true);
    });

    it('refuses --project as an unknown option', () => {
        expect(() => parseCliArgs([...base, '--project', 'Sourdaw Roadmap'])).toThrow(/unknown option: --project/);
    });

    it('rejects a milestone with no value', () => {
        expect(() => parseCliArgs([...base, '--milestone'])).toThrow(/missing value for --milestone/);
        expect(() => parseCliArgs([...base, '--milestone', '   '])).toThrow(/--milestone is empty/);
    });

    /**
     * Swallowing the next flag as a value is worse than a plain parse error: `--milestone --create`
     * used to parse as milestone `--create` with `create` still false, so the operator asked to
     * file an issue, got a preview, and saw exit code 0.
     */
    it('rejects an option where a value belongs', () => {
        expect(() => parseCliArgs([...base, '--milestone', '--create'])).toThrow(
            /missing value for --milestone: --create is an option, not a value/
        );
        expect(() => parseCliArgs(['spec', '--fields', '{"scope":"arrangement"}', '--title', '--create'])).toThrow(
            /missing value for --title: --create is an option, not a value/
        );
        expect(() => parseCliArgs(['spec', '--title', 'mixer', '--fields', '--create'])).toThrow(
            /missing value for --fields: --create is an option, not a value/
        );
    });

    it('rejects a repeated milestone', () => {
        expect(() => parseCliArgs([...base, '--milestone', 'One', '--milestone', 'Two'])).toThrow(
            /duplicate option: --milestone/
        );
    });
});

describe('defaultNativeStatusForTemplate', () => {
    it('maps every resolved form stem to its native status default', () => {
        const expected: Record<string, 'Todo' | 'Backlog'> = {
            bug_report: 'Todo',
            feature_request: 'Todo',
            task: 'Todo',
            epic: 'Backlog',
            spec: 'Backlog',
            audit: 'Backlog',
            change_plan: 'Backlog',
            research: 'Backlog',
            inventory: 'Backlog',
        };
        for (const [stem, status] of Object.entries(expected)) {
            expect(defaultNativeStatusForTemplate(join(templates, `${stem}.yml`))).toBe(status);
        }
    });

    it('uses the alias-resolved template path', () => {
        expect(defaultNativeStatusForTemplate(resolveTemplatePath(templates, 'bug'))).toBe('Todo');
        expect(defaultNativeStatusForTemplate(resolveTemplatePath(templates, 'feature'))).toBe('Todo');
        expect(defaultNativeStatusForTemplate(resolveTemplatePath(templates, 'change-plan'))).toBe('Backlog');
    });
});

describe('runCli', () => {
    const fields = '{"scope":"arrangement","priority":"P1","intent":"i","requirements":"r"}';
    const filing = ['spec', '--title', 'mixer: mute groups', '--fields', fields, '--label', 'enhancement'];
    const taskFields = JSON.stringify({
        parent_spec: '2037',
        scope: 'ai',
        priority: 'P2',
        requirements: 'AC-001',
        affected_areas: 'scripts/',
        do_not_change: 'None',
        siblings: 'None',
        preservation: 'None',
        verify: 'n/a',
    });
    const taskFiling = ['task', '--title', 'route an issue', '--fields', taskFields];

    /**
     * The runner is injected rather than mocked at `node:child_process`, because filing is an
     * irreversible public write: a module mock that silently stops intercepting files a real issue
     * and no assertion here would notice.
     */
    function fakeGh(result: { status: number; stdout: string; stderr: string }) {
        const calls: string[][] = [];
        return {
            calls,
            run: (args: string[]) => {
                calls.push(args);
                return result;
            },
        };
    }

    const created = { status: 0, stdout: 'https://github.com/jcosta33/sourdaw/issues/2270\n', stderr: '' };

    const STATUS_ROWS = [
        { id: 'S_backlog', name: 'Backlog', category: { key: 'backlog', state: 'OPEN' } },
        { id: 'S_todo', name: 'Todo', category: { key: 'planned', state: 'OPEN' } },
        { id: 'S_in_progress', name: 'In progress', category: { key: 'started', state: 'OPEN' } },
        { id: 'S_in_review', name: 'In review', category: { key: 'started', state: 'OPEN' } },
    ];

    type StatusFailure = 'read' | 'set' | undefined;
    type GhResult = { status: number; stdout: string; stderr: string };
    const LIVE_LABELS = [
        'bug',
        'enhancement',
        'epic',
        'maintenance',
        'test-gap',
        'tracking',
        'needs-evidence',
        'priority:P0',
        'priority:P1',
        'priority:P2',
        'priority:P3',
    ];

    /**
     * Answers the live label list, the create, and the native-status GraphQL read/mutation from a
     * fixture. Every other argv is a test failure, so an unexpected project read or second create
     * cannot pass silently.
     */
    function fakeFilingGh(
        failure?: StatusFailure,
        options: { missingLabels?: readonly string[]; createResult?: GhResult } = {}
    ) {
        const calls: string[][] = [];
        let createdLabels: string[] = [];
        const run = (args: string[]) => {
            calls.push(args);
            if (args[0] === 'label' && args[1] === 'list') {
                const missing = new Set(options.missingLabels ?? []);
                return {
                    status: 0,
                    stdout: JSON.stringify(
                        LIVE_LABELS.filter((label) => !missing.has(label)).map((name) => ({ name }))
                    ),
                    stderr: '',
                };
            }
            if (args[0] === 'issue' && args[1] === 'create') {
                if (options.createResult !== undefined) {
                    return options.createResult;
                }
                createdLabels = args.flatMap((arg, index) => (arg === '--label' ? [args[index + 1] ?? ''] : []));
                return created;
            }
            if (args[0] === 'api' && args[1] === 'graphql') {
                const query = args.find((arg) => arg.startsWith('query=')) ?? '';
                if (query.slice('query='.length).startsWith('mutation')) {
                    if (failure === 'set') {
                        return { status: 1, stdout: '', stderr: 'status mutation failed' };
                    }
                    const statusId = args.find((arg) => arg.startsWith('statusId='))?.slice('statusId='.length);
                    const status = STATUS_ROWS.find((row) => row.id === statusId);
                    return {
                        status: 0,
                        stdout: JSON.stringify({
                            data: {
                                setIssueStatus: {
                                    issue: { id: 'I_2270', state: 'OPEN', status },
                                },
                            },
                        }),
                        stderr: '',
                    };
                }
                if (failure === 'read') {
                    return { status: 1, stdout: '', stderr: 'status read failed' };
                }
                return {
                    status: 0,
                    stdout: JSON.stringify({
                        data: {
                            repository: {
                                planningStatuses: { totalCount: STATUS_ROWS.length, nodes: STATUS_ROWS },
                                issue: {
                                    id: 'I_2270',
                                    state: 'OPEN',
                                    status: null,
                                    labels: {
                                        totalCount: createdLabels.length,
                                        nodes: createdLabels.map((name) => ({ name })),
                                    },
                                },
                            },
                        },
                    }),
                    stderr: '',
                };
            }
            throw new Error(`unexpected gh call: ${args.join(' ')}`);
        };
        return { calls, run };
    }

    function templateArgument(stem: string): string {
        if (stem === 'bug_report') {
            return 'bug';
        }
        if (stem === 'feature_request') {
            return 'feature';
        }
        return stem;
    }

    function fieldsForTemplate(file: string): string {
        const form = parseIssueForm(load(file));
        const values: Record<string, string> = {};
        for (const field of form.fields) {
            if (field.required) {
                values[field.id] = field.options?.[0] ?? 'x';
            }
        }
        return JSON.stringify(values);
    }

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('refuses both preview and --create for a Task without a descriptive --label and calls gh zero times', () => {
        const consoleError = vi.spyOn(console, 'error').mockReturnValue(undefined);
        const gh = fakeGh(created);

        expect(runCli(taskFiling, gh.run)).toBe(1);
        expect(runCli([...taskFiling, '--create'], gh.run)).toBe(1);
        expect(gh.calls).toEqual([]);
        expect(String(consoleError.mock.calls[0]?.[0])).toContain('descriptive label');
        expect(String(consoleError.mock.calls[1]?.[0])).toContain('descriptive label');
    });

    it('previews a Task with --label without calling gh and without any workflow label', () => {
        const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const gh = fakeGh(created);

        expect(runCli([...taskFiling, '--label', 'test-gap'], gh.run)).toBe(0);
        expect(gh.calls).toEqual([]);
        expect(JSON.parse(String(stdout.mock.calls[0]?.[0])).labels).toEqual(['priority:P2', 'test-gap']);
    });

    it('creates a Task with --label test-gap and validates it against live labels', () => {
        vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const gh = fakeFilingGh();

        expect(runCli([...taskFiling, '--label', 'test-gap', '--create'], gh.run)).toBe(0);
        expect(gh.calls[0]?.slice(0, 2)).toEqual(['label', 'list']);
        expect(gh.calls[1]).toContain('--label');
        expect(gh.calls[1]).toContain('test-gap');
    });

    it('refuses --create when --label is missing from live repository labels before issue create', () => {
        const consoleError = vi.spyOn(console, 'error').mockReturnValue(undefined);
        const gh = fakeFilingGh();

        expect(runCli([...taskFiling, '--label', 'nonexistent', '--create'], gh.run)).toBe(1);
        expect(String(consoleError.mock.calls[0]?.[0])).toContain('missing required label(s)');
        expect(String(consoleError.mock.calls[0]?.[0])).toContain('nonexistent');
        expect(gh.calls).toHaveLength(1);
        expect(gh.calls.filter((call) => call[0] === 'issue' && call[1] === 'create')).toHaveLength(0);
    });

    it('sets each template native status default from the created issue through live planning statuses', () => {
        vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const expected: Record<string, 'Todo' | 'Backlog'> = {
            bug_report: 'Todo',
            feature_request: 'Todo',
            task: 'Todo',
            epic: 'Backlog',
            spec: 'Backlog',
            audit: 'Backlog',
            change_plan: 'Backlog',
            research: 'Backlog',
            inventory: 'Backlog',
        };
        for (const [stem, status] of Object.entries(expected)) {
            const gh = fakeFilingGh();
            const template = templateArgument(stem);
            const extraLabels: string[] = [];
            if (['task', 'spec', 'audit', 'research', 'inventory'].includes(stem)) {
                extraLabels.push('--label', 'maintenance');
            }
            const code = runCli(
                [
                    template,
                    '--title',
                    'probe the default',
                    '--fields',
                    fieldsForTemplate(`${stem}.yml`),
                    ...extraLabels,
                    '--create',
                ],
                gh.run
            );
            expect(code, `${stem} exit`).toBe(0);
            expect(gh.calls.map((call) => [call[0], call[1]])).toEqual([
                ['label', 'list'],
                ['issue', 'create'],
                ['api', 'graphql'],
                ['api', 'graphql'],
            ]);
            const createArgs = gh.calls[1] ?? [];
            expect(createArgs).not.toContain('--project');
            expect(createArgs.some((arg) => arg.startsWith('status:') || arg.startsWith('project:'))).toBe(false);
            const statusId = status === 'Todo' ? 'S_todo' : 'S_backlog';
            expect(gh.calls[3]?.find((arg) => arg.startsWith('statusId='))).toBe(`statusId=${statusId}`);
            const output = JSON.parse(String(vi.mocked(process.stdout.write).mock.calls.at(-1)?.[0]));
            expect(output.nativeStatus).toBe(status);
            expect(output.url).toBe('https://github.com/jcosta33/sourdaw/issues/2270');
            expect(output.number).toBe(2270);
            expect(output.title).toBeTypeOf('string');
            expect(Array.isArray(output.labels)).toBe(true);
        }
    });

    it('leaves the milestone argv intact alongside the native status write', () => {
        const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const gh = fakeFilingGh();

        const code = runCli([...filing, '--milestone', 'Editor Groundwork', '--create'], gh.run);

        expect(code).toBe(0);
        expect(gh.calls[1]?.slice(-2)).toEqual(['--milestone', 'Editor Groundwork']);
        expect(gh.calls).toHaveLength(4);
        expect(String(stdout.mock.calls.at(-1)?.[0])).toContain('"number": 2270');
    });

    /**
     * Without `--repo`, gh picks the repository from the caller checkout's git config, where a
     * `remote.<name>.gh-resolved` key any lane can write overrides the remote URL.
     */
    it('names the required repository on the create call', () => {
        vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const gh = fakeFilingGh();

        expect(runCli([...filing, '--create'], gh.run)).toBe(0);

        expect(gh.calls[1]?.slice(0, 4)).toEqual(['issue', 'create', '--repo', 'jcosta33/sourdaw']);
    });

    it('refuses a created url outside the required repository before any status write', () => {
        const consoleError = vi.spyOn(console, 'error').mockReturnValue(undefined);
        const gh = fakeFilingGh(undefined, {
            createResult: { status: 0, stdout: 'https://github.com/cli/cli/issues/2270\n', stderr: '' },
        });

        expect(runCli([...filing, '--create'], gh.run)).toBe(1);

        expect(String(consoleError.mock.calls[0]?.[0])).toBe(
            'gh issue create returned an unreadable url: https://github.com/cli/cli/issues/2270'
        );
        expect(gh.calls).toHaveLength(2);
        expect(gh.calls.filter((call) => call[0] === 'issue' && call[1] === 'create')).toHaveLength(1);
    });

    it('reaches gh only with --create', () => {
        const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const gh = fakeFilingGh();

        expect(runCli([...filing, '--milestone', 'Editor Groundwork'], gh.run)).toBe(0);

        expect(gh.calls).toEqual([]);
        expect(String(stdout.mock.calls[0]?.[0])).toContain('"title": "spec(arrangement): mixer: mute groups"');
    });

    it('validates every rendered label against the live repository before creating', () => {
        vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const gh = fakeFilingGh();

        expect(runCli([...filing, '--create'], gh.run)).toBe(0);

        expect(gh.calls[0]).toEqual([
            'label',
            'list',
            '--repo',
            'jcosta33/sourdaw',
            '--limit',
            '200',
            '--json',
            'name',
        ]);
        expect(gh.calls[1]?.slice(0, 3)).toEqual(['issue', 'create', '--repo']);
        expect(gh.calls.filter((call) => call[0] === 'issue' && call[1] === 'create')).toHaveLength(1);
    });

    it('refuses create and names all missing rendered labels before any issue-create call', () => {
        const consoleError = vi.spyOn(console, 'error').mockReturnValue(undefined);
        const gh = fakeFilingGh(undefined, { missingLabels: ['tracking', 'priority:P1'] });

        expect(runCli([...filing, '--create'], gh.run)).toBe(1);

        const reported = String(consoleError.mock.calls[0]?.[0]);
        expect(reported).toContain('missing required label(s) in jcosta33/sourdaw: priority:P1, tracking');
        expect(gh.calls).toHaveLength(1);
        expect(gh.calls.filter((call) => call[0] === 'issue' && call[1] === 'create')).toHaveLength(0);
    });

    it('refuses --project before creating anything', () => {
        const consoleError = vi.spyOn(console, 'error').mockReturnValue(undefined);
        const gh = fakeFilingGh();

        expect(runCli([...filing, '--project', 'Sourdaw Roadmap', '--create'], gh.run)).toBe(1);

        expect(String(consoleError.mock.calls[0]?.[0])).toContain('unknown option: --project');
        expect(gh.calls).toEqual([]);
    });

    it('names the created issue and says its native status was not set when the status read fails', () => {
        const consoleError = vi.spyOn(console, 'error').mockReturnValue(undefined);
        vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const gh = fakeFilingGh('read');

        expect(runCli([...filing, '--create'], gh.run)).toBe(1);

        const reported = String(consoleError.mock.calls[0]?.[0]);
        expect(reported).toContain('https://github.com/jcosta33/sourdaw/issues/2270');
        expect(reported).toContain('#2270');
        expect(reported).toContain('native status "Backlog" was not set');
        expect(reported).toContain('status read failed');
        expect(reported).toContain('do not retry the create');
        expect(gh.calls.filter((call) => call[0] === 'issue' && call[1] === 'create')).toHaveLength(1);
        expect(vi.mocked(process.stdout.write).mock.calls).toEqual([]);
    });

    it('names the created issue and says its native status was not set when the status mutation fails', () => {
        const consoleError = vi.spyOn(console, 'error').mockReturnValue(undefined);
        vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const gh = fakeFilingGh('set');

        expect(runCli([...filing, '--create'], gh.run)).toBe(1);

        const reported = String(consoleError.mock.calls[0]?.[0]);
        expect(reported).toContain('created issue https://github.com/jcosta33/sourdaw/issues/2270 (#2270)');
        expect(reported).toContain('native status "Backlog" was not set');
        expect(reported).toContain('status mutation failed');
        expect(gh.calls.filter((call) => call[0] === 'issue' && call[1] === 'create')).toHaveLength(1);
    });

    it('reports a plain create failure without claiming the issue exists', () => {
        const consoleError = vi.spyOn(console, 'error').mockReturnValue(undefined);
        const gh = fakeFilingGh(undefined, {
            createResult: { status: 1, stdout: '', stderr: 'GraphQL: Could not resolve to a Repository\n' },
        });

        expect(runCli([...filing, '--milestone', 'Editor Groundwork', '--create'], gh.run)).toBe(1);

        expect(String(consoleError.mock.calls[0]?.[0])).toBe('GraphQL: Could not resolve to a Repository');
        expect(gh.calls).toHaveLength(2);
        expect(gh.calls.filter((call) => call[0] === 'issue' && call[1] === 'create')).toHaveLength(1);
    });
});

/** Sets `overrides` in the process environment for the body and restores every key afterwards. */
function withProcessEnv(overrides: Record<string, string>, body: () => void): void {
    const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
    Object.assign(process.env, overrides);
    try {
        body();
    } finally {
        for (const [key, value] of previous) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    }
}

describe('the default gh runner', () => {
    it('starts a token-bearing gh outside the checkout it is run from, without the routing that leads back to it', () => {
        const checkout = realpathSync(process.cwd());
        const gitDir = spawnSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).stdout.trim();
        withProcessEnv({ GH_TOKEN: `sentinel-${process.pid}`, GIT_DIR: gitDir, GIT_WORK_TREE: checkout }, () => {
            withRecordingGh('', (recorded) => {
                expect(spawnGh(['issue', 'list', '--repo', 'jcosta33/sourdaw']).status).toBe(0);

                expect(recorded().toplevel).toBe('');
                expect(recorded().cwd).not.toBe(checkout);
            });
        });
    });
});
