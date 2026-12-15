import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    composeIssueTitle,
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
    it('marks only Features-specific forms for native project routing', () => {
        for (const name of ['feature_request.yml', 'spec.yml', 'campaign.yml']) {
            expect(parseIssueForm(load(name)).labels).toContain('project:features');
        }
        for (const name of ['task.yml', 'audit.yml', 'research.yml', 'inventory.yml']) {
            expect(parseIssueForm(load(name)).labels).not.toContain('project:features');
        }
    });

    it('keeps markdown blocks out of fillable fields', () => {
        const form = parseIssueForm(load('spec.yml'));
        expect(form.titlePrefix).toBe('spec(scope): ');
        expect(form.labels).toEqual(['status:tracking', 'project:features']);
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

    it('captures Campaign operating-loop default', () => {
        const loop = parseIssueForm(load('campaign.yml')).fields.find((field) => field.id === 'operating_loop');
        expect(loop?.required).toBe(true);
        expect(loop?.defaultValue).toMatch(/^1\. Read this campaign and every authority\./);
        expect(loop?.defaultValue).toContain('and ownership');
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
        });

        expect(submission.title).toBe('spec(arrangement): mixer: mute groups');
        expect(submission.labels).toEqual(['status:tracking', 'project:features', 'priority:P1']);
        expect(submission.body).toContain('### Intent\n\nMute groups exist for the mixer operator.');
        expect(submission.body).toContain('### Boundary\n\n_No response_');
        expect(submission.body).not.toContain('Secrets stay in');
        expect(submission.body).not.toContain('File when every blocking choice');
    });

    it('uses the Campaign operating-loop default when omitted', () => {
        const submission = renderIssueSubmission(parseIssueForm(load('campaign.yml')), {
            title: 'feat(campaign): native plugins',
            fields: {
                priority: 'P2',
                objective: 'Ship native plugin hosting.',
                completion: 'A hosted plugin processes audio.',
                authorities: 'ADR 0021.',
                stops: 'None.',
            },
        });
        expect(submission.body).toContain('### Operating loop\n\n1. Read this campaign and every authority.');
        expect(submission.labels).toEqual(['epic', 'status:tracking', 'project:features', 'priority:P2']);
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
        expect(submission.labels).toEqual(['bug', 'status:ready', 'priority:P0']);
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
            renderIssueSubmission(parseIssueForm(load('campaign.yml')), {
                title: 'feat(campaign): native plugins',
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
                (option) => renderIssueSubmission(form, { title: 'subject', fields: minimalFields(form, option) }).title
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
        labels: ['status:tracking', 'priority:P1'],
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
        'status:tracking',
        '--label',
        'priority:P1',
    ];

    it('passes title, body, and each label', () => {
        expect(ghIssueCreateArgs(submission)).toEqual(labelledArgs);
    });

    it('adds nothing when neither milestone nor project is given', () => {
        expect(ghIssueCreateArgs(submission, {})).toEqual(labelledArgs);
    });

    it('adds nothing for empty metadata values', () => {
        expect(ghIssueCreateArgs(submission, { milestone: '', project: '' })).toEqual(labelledArgs);
    });

    it('appends the milestone alone', () => {
        expect(ghIssueCreateArgs(submission, { milestone: 'v1.2' })).toEqual([...labelledArgs, '--milestone', 'v1.2']);
    });

    it('appends the project alone', () => {
        expect(ghIssueCreateArgs(submission, { project: 'Sourdaw Roadmap' })).toEqual([
            ...labelledArgs,
            '--project',
            'Sourdaw Roadmap',
        ]);
    });

    it('orders labels, then milestone, then project', () => {
        expect(ghIssueCreateArgs(submission, { milestone: 'Editor Groundwork', project: 'Sourdaw Roadmap' })).toEqual([
            ...labelledArgs,
            '--milestone',
            'Editor Groundwork',
            '--project',
            'Sourdaw Roadmap',
        ]);
    });
});

describe('parseCliArgs', () => {
    const base = ['spec', '--title', 'mixer: mute groups', '--fields', '{"scope":"arrangement"}'];

    it('leaves milestone and project unset when the flags are absent', () => {
        const parsed = parseCliArgs([...base, '--create']);
        expect(parsed.create).toBe(true);
        expect(parsed.milestone).toBeUndefined();
        expect(parsed.project).toBeUndefined();
    });

    /**
     * Without `--create` the run is a preview. Filing is irreversible on a public tracker, so the
     * default has to be pinned: a `create` that defaults to true turns every preview into a write.
     */
    it('stays a dry run without --create', () => {
        expect(parseCliArgs(base).create).toBe(false);
        expect(parseCliArgs([...base, '--project', 'Sourdaw Roadmap']).create).toBe(false);
    });

    it('reads a milestone title', () => {
        expect(parseCliArgs([...base, '--milestone', 'Editor Groundwork']).milestone).toBe('Editor Groundwork');
        expect(parseCliArgs([...base, '--milestone', 'v1.2']).milestone).toBe('v1.2');
    });

    it('reads a project title and trims it', () => {
        expect(parseCliArgs([...base, '--project', '  Sourdaw Roadmap  ']).project).toBe('Sourdaw Roadmap');
    });

    it('reads both flags alongside --create', () => {
        const parsed = parseCliArgs([
            ...base,
            '--milestone',
            'Editor Groundwork',
            '--project',
            'Sourdaw Roadmap',
            '--create',
        ]);
        expect(parsed.milestone).toBe('Editor Groundwork');
        expect(parsed.project).toBe('Sourdaw Roadmap');
        expect(parsed.create).toBe(true);
    });

    it('rejects a milestone with no value', () => {
        expect(() => parseCliArgs([...base, '--milestone'])).toThrow(/missing value for --milestone/);
        expect(() => parseCliArgs([...base, '--milestone', '   '])).toThrow(/--milestone is empty/);
    });

    it('rejects a project with no value', () => {
        expect(() => parseCliArgs([...base, '--project'])).toThrow(/missing value for --project/);
        expect(() => parseCliArgs([...base, '--project', '   '])).toThrow(/--project is empty/);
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
        expect(() => parseCliArgs([...base, '--project', '--create'])).toThrow(
            /missing value for --project: --create is an option, not a value/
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

    it('rejects a repeated project', () => {
        expect(() => parseCliArgs([...base, '--project', 'One', '--project', 'Two'])).toThrow(
            /duplicate option: --project/
        );
    });

    it('rejects a comma-separated project list before gh can attach both projects', () => {
        expect(() => parseCliArgs([...base, '--project', 'Sourdaw Bugs,Sourdaw Features'])).toThrow(
            /--project accepts one project title/
        );
        expect(() => parseCliArgs([...base, '--project', '"sourdaw features"'])).toThrow(
            /--project accepts one project title/
        );
    });
});

describe('runCli', () => {
    const fields = '{"scope":"arrangement","priority":"P1","intent":"i","requirements":"r"}';
    const filing = ['spec', '--title', 'mixer: mute groups', '--fields', fields];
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
    const featureFields = JSON.stringify({
        scope: 'ai',
        priority: 'P2',
        intent: 'Enable a command.',
        done_when: 'The command runs.',
    });
    const featureFiling = ['feature', '--title', 'new command', '--fields', featureFields];
    const bugFields = JSON.stringify({
        scope: 'ai',
        priority: 'P2',
        description: 'The command fails.',
        reproduction: 'Run the command.',
    });
    const changePlanFields = JSON.stringify({
        kind: 'refactor',
        scope: 'ai',
        priority: 'P2',
        baseline: 'Existing behavior.',
        target: 'Simpler structure.',
        preservation: 'Keep output.',
        waves: 'One wave.',
        cutover: 'Swap implementation.',
        task_split: 'None.',
    });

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

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('leaves a generic Task unclassified without an explicit project', () => {
        const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const gh = fakeGh(created);

        expect(runCli(taskFiling, gh.run)).toBe(0);
        expect(gh.calls).toEqual([]);
        expect(JSON.parse(String(stdout.mock.calls[0]?.[0])).labels).toEqual(['status:ready', 'priority:P2']);
    });

    it('routes a generic Task to Features in both preview and create arguments', () => {
        const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const gh = fakeGh(created);
        for (const project of ['sOuRdAw FeAtUrEs', 'ſourdaw Features']) {
            const args = [...taskFiling, '--project', project];
            expect(runCli(args, gh.run)).toBe(0);
            expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0])).labels).toEqual([
                'status:ready',
                'priority:P2',
                'project:features',
            ]);
            expect(runCli([...args, '--create'], gh.run)).toBe(0);
            expect(gh.calls.at(-1)?.filter((arg) => arg === 'project:features')).toEqual(['project:features']);
            expect(gh.calls.at(-1)?.slice(-2)).toEqual(['--project', project]);
            expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0])).labels).toContain('project:features');
        }
        expect(gh.calls).toHaveLength(2);
    });

    it('suppresses a Feature form route when Bugs or Refactors is selected', () => {
        const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const gh = fakeGh(created);
        for (const project of ['sOuRdAw BuGs', 'sOuRdAw ReFaCtOrS', 'Sourdaw Refactorſ']) {
            const args = [...featureFiling, '--project', project];
            expect(runCli(args, gh.run)).toBe(0);
            expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0])).labels).not.toContain('project:features');
            expect(runCli([...args, '--create'], gh.run)).toBe(0);
            expect(gh.calls.at(-1)).not.toContain('project:features');
        }
    });

    it('refuses Bug and Change plan forms targeting Features before an issue is created', () => {
        const consoleError = vi.spyOn(console, 'error').mockReturnValue(undefined);
        vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const gh = fakeGh(created);
        const forms: { template: string; fields: string }[] = [
            { template: 'bug', fields: bugFields },
            { template: 'BUG_REPORT', fields: bugFields },
            { template: 'change-plan', fields: changePlanFields },
            { template: 'CHANGE_PLAN', fields: changePlanFields },
        ];
        for (const { template, fields } of forms) {
            expect(runCli([template, '--title', 'valid fields', '--fields', fields], gh.run)).toBe(0);
            for (const project of ['sOuRdAw FeAtUrEs', 'ſourdaw Features']) {
                expect(
                    runCli(
                        [template, '--title', 'misrouted', '--fields', fields, '--project', project, '--create'],
                        gh.run
                    )
                ).toBe(1);
                expect(String(consoleError.mock.calls.at(-1)?.[0])).toContain('cannot target Sourdaw Features');
            }
        }
        expect(gh.calls).toEqual([]);
    });

    it('refuses CSV project syntax on a Bug form before invoking gh', () => {
        const consoleError = vi.spyOn(console, 'error').mockReturnValue(undefined);
        const gh = fakeGh(created);
        for (const project of ['Sourdaw Bugs,Sourdaw Features', '"sourdaw features"']) {
            expect(
                runCli(['bug', '--title', 'misrouted', '--fields', '{}', '--project', project, '--create'], gh.run)
            ).toBe(1);
            expect(String(consoleError.mock.calls.at(-1)?.[0])).toContain('--project accepts one project title');
        }
        expect(gh.calls).toEqual([]);
    });

    /**
     * `parseCliArgs` and `ghIssueCreateArgs` each have their own tests, and both stay green when
     * the seam between them is cut — the flags parse, validate, and are then dropped before `gh`
     * is reached. Only an assertion on the argv that actually leaves the process sees that.
     */
    it('hands the parsed milestone and project to gh', () => {
        const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const gh = fakeGh(created);

        const code = runCli(
            [...filing, '--milestone', 'Editor Groundwork', '--project', 'Sourdaw Roadmap', '--create'],
            gh.run
        );

        expect(code).toBe(0);
        expect(gh.calls).toHaveLength(1);
        expect(gh.calls[0]?.slice(-4)).toEqual(['--milestone', 'Editor Groundwork', '--project', 'Sourdaw Roadmap']);
        expect(String(stdout.mock.calls[0]?.[0])).toContain('"number": 2270');
    });

    /**
     * Without `--repo`, gh picks the repository from the caller checkout's git config, where a
     * `remote.<name>.gh-resolved` key any lane can write overrides the remote URL.
     */
    it('names the required repository on the create call', () => {
        vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const gh = fakeGh(created);

        expect(runCli([...filing, '--create'], gh.run)).toBe(0);

        expect(gh.calls).toHaveLength(1);
        expect(gh.calls[0]?.slice(0, 4)).toEqual(['issue', 'create', '--repo', 'jcosta33/sourdaw']);
    });

    it('refuses a created url outside the required repository', () => {
        const consoleError = vi.spyOn(console, 'error').mockReturnValue(undefined);
        const gh = fakeGh({ status: 0, stdout: 'https://github.com/cli/cli/issues/2270\n', stderr: '' });

        expect(runCli([...filing, '--create'], gh.run)).toBe(1);

        expect(String(consoleError.mock.calls[0]?.[0])).toBe(
            'gh issue create returned an unreadable url: https://github.com/cli/cli/issues/2270'
        );
    });

    it('reaches gh only with --create', () => {
        const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
        const gh = fakeGh(created);

        expect(runCli([...filing, '--milestone', 'Editor Groundwork'], gh.run)).toBe(0);

        expect(gh.calls).toEqual([]);
        expect(String(stdout.mock.calls[0]?.[0])).toContain('"title": "spec(arrangement): mixer: mute groups"');
    });

    /**
     * gh attaches a v2 project in a second mutation after `createIssue` has already returned an
     * issue, and `create.go` returns on that error before printing the URL. A nonzero exit with
     * `--project` set therefore does not mean nothing was filed, and a blind retry duplicates it.
     */
    it('says the issue may exist when a project attach fails', () => {
        const consoleError = vi.spyOn(console, 'error').mockReturnValue(undefined);
        const gh = fakeGh({ status: 1, stdout: '', stderr: 'failed to add project: HTTP 403\n' });

        expect(runCli([...filing, '--project', 'Sourdaw Roadmap', '--create'], gh.run)).toBe(1);

        const reported = String(consoleError.mock.calls[0]?.[0]);
        expect(reported).toContain('failed to add project: HTTP 403');
        expect(reported).toContain('the issue may already have been created');
    });

    it('does not hedge on a failure with no project to attach', () => {
        const consoleError = vi.spyOn(console, 'error').mockReturnValue(undefined);
        const gh = fakeGh({ status: 1, stdout: '', stderr: 'GraphQL: Could not resolve to a Repository\n' });

        expect(runCli([...filing, '--milestone', 'Editor Groundwork', '--create'], gh.run)).toBe(1);

        expect(String(consoleError.mock.calls[0]?.[0])).toBe('GraphQL: Could not resolve to a Repository');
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
