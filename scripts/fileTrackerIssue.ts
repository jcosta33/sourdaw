import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { REQUIRED_REPOSITORY } from './githubAppIdentity.ts';
import { withGhChildLocation } from './tokenBearingChildPlacement.ts';

export type IssueFormField = {
    type: string;
    id: string;
    label: string;
    required: boolean;
    defaultValue?: string;
    options?: string[];
};

export type IssueForm = {
    name: string;
    titlePrefix: string;
    labels: string[];
    fields: IssueFormField[];
};

export type IssueSubmission = {
    title: string;
    labels: string[];
    body: string;
};

export type IssueMetadata = {
    milestone?: string;
    project?: string;
};

const TEMPLATE_ALIASES: Record<string, string> = {
    bug: 'bug_report',
    feature: 'feature_request',
    'change-plan': 'change_plan',
};

const FEATURES_PROJECT = 'Sourdaw Features';
const FEATURES_ROUTE_LABEL = 'project:features';
const FEATURES_PROJECT_PATTERN = /^Sourdaw Features$/iu;
const NON_FEATURES_PROJECT_PATTERNS = [/^Sourdaw Bugs$/iu, /^Sourdaw Refactors$/iu];
const NON_FEATURES_TEMPLATES = new Set(['bug_report', 'change_plan']);

function isProject(project: string | undefined, pattern: RegExp): boolean {
    // gh resolves project titles with Go EqualFold, which shares Unicode simple folding with /iu.
    return project !== undefined && pattern.test(project);
}

const USAGE =
    'pnpm issue:file <template> --title <title> --fields <json> [--create] [--milestone <value>] [--project <value>]';

export function resolveTemplatePath(templatesDir: string, name: string): string {
    const canonicalName = name.toLowerCase();
    const stem = TEMPLATE_ALIASES[canonicalName] ?? canonicalName;
    const path = join(templatesDir, `${stem}.yml`);
    if (!existsSync(path)) {
        fail(`unknown issue template: ${name}`);
    }
    return path;
}

export function parseIssueForm(yaml: string): IssueForm {
    const titlePrefix = quotedScalar(yaml, 'title');
    const labels = jsonScalar<string[]>(yaml, 'labels');
    const name = plainScalar(yaml, 'name');
    const bodyIndex = yaml.search(/^body:\s*$/m);
    if (bodyIndex < 0) {
        fail('issue form has no body');
    }
    const items = yaml
        .slice(bodyIndex)
        .split(/\n {2}- type: /)
        .slice(1);
    const fields: IssueFormField[] = [];
    for (const item of items) {
        const type = item.split('\n', 1)[0]?.trim();
        if (type === undefined || type === 'markdown') {
            continue;
        }
        const id = plainInBlock(item, 'id');
        const labelRaw = plainInBlock(item, 'label');
        if (id === undefined || labelRaw === undefined) {
            fail(`issue form field is missing id or label: ${type}`);
        }
        const label = unquote(labelRaw);
        const required = /required:\s*true/.test(item);
        const defaultValue = blockScalar(item, 'value');
        const options = listScalar(item, 'options');
        fields.push({
            type,
            id,
            label,
            required,
            ...(defaultValue !== undefined ? { defaultValue } : {}),
            ...(options !== undefined ? { options } : {}),
        });
    }
    return { name, titlePrefix, labels, fields };
}

export function composeIssueTitle(prefix: string, title: string, scopeToken?: string, callerScope?: string): string {
    const trimmed = title.trim();
    if (/^[a-z]+\((?:[^()]|\([^()]*\))+\): /.test(trimmed)) {
        return applyScopeToken(trimmed, scopeToken);
    }
    const typed = applyScopeToken(prefix, scopeToken);
    const subject = stripMatchingScopeSubject(trimmed, [callerScope, scopeToken]);
    return `${typed}${subject}`;
}

function applyScopeToken(text: string, scopeToken: string | undefined): string {
    if (scopeToken !== undefined && text.includes('(scope)')) {
        return text.replace('(scope)', () => `(${scopeToken})`);
    }
    return text;
}

function stripMatchingScopeSubject(title: string, candidates: readonly (string | undefined)[]): string {
    const matched = candidates.find((candidate) => candidate !== undefined && title.startsWith(`${candidate}: `));
    return matched === undefined ? title : title.slice(matched.length + 2);
}

export function titleSubject(title: string): string {
    const match = /^[a-z]+(?:\((?:[^()]|\([^()]*\))+\))?:\s*(.*)$/.exec(title.trim());
    if (match?.[1] !== undefined) {
        return match[1].trim();
    }
    return title.trim();
}

export function renderIssueSubmission(
    form: IssueForm,
    input: { title: string; fields: Record<string, string> }
): IssueSubmission {
    if (titleSubject(input.title) === '') {
        fail('title is empty');
    }
    assertKnownFields(form, input.fields);
    const sections: string[] = [];
    const labels = [...form.labels];
    let scope: string | undefined;
    let callerScope: string | undefined;
    for (const field of form.fields) {
        const provided = input.fields[field.id];
        const raw = nonempty(provided) ?? nonempty(field.defaultValue);
        if (raw === undefined) {
            if (field.required) {
                fail(`missing required field: ${field.id}`);
            }
            sections.push(`### ${field.label}\n\n_No response_`);
            continue;
        }
        const value = field.options !== undefined ? resolveOption(raw, field.options, field.id) : raw.trimEnd();
        if (field.id === 'scope') {
            scope = field.options !== undefined ? titleScope(raw, value) : raw.trim();
            callerScope = raw.trim();
        }
        if (field.id === 'priority' && /^P[0-3]$/.test(value)) {
            labels.push(`priority:${value}`);
        }
        sections.push(`### ${field.label}\n\n${value}`);
    }
    return {
        title: composeIssueTitle(form.titlePrefix, input.title, scope, callerScope),
        labels,
        body: `${sections.join('\n\n')}\n`,
    };
}

function assertKnownFields(form: IssueForm, fields: Record<string, string>): void {
    const known = new Set(form.fields.map((field) => field.id));
    const unknown = Object.keys(fields).filter((key) => !known.has(key));
    if (unknown.length > 0) {
        fail(`unknown field for this form: ${unknown.join(', ')}`);
    }
}

function routeIssueSubmission(submission: IssueSubmission, project: string | undefined): IssueSubmission {
    if (isProject(project, FEATURES_PROJECT_PATTERN) && !submission.labels.includes(FEATURES_ROUTE_LABEL)) {
        return { ...submission, labels: [...submission.labels, FEATURES_ROUTE_LABEL] };
    }
    if (NON_FEATURES_PROJECT_PATTERNS.some((pattern) => isProject(project, pattern))) {
        return { ...submission, labels: submission.labels.filter((label) => label !== FEATURES_ROUTE_LABEL) };
    }
    return submission;
}

export function parseCliArgs(args: string[]): {
    help: boolean;
    create: boolean;
    template?: string;
    title?: string;
    fieldsPath?: string;
    milestone?: string;
    project?: string;
} {
    if (args[0] === '--help') {
        return { help: true, create: false };
    }
    const template = args[0];
    if (template === undefined || template.startsWith('--')) {
        fail(`usage: ${USAGE}`);
    }
    let title: string | undefined;
    let fieldsPath: string | undefined;
    let milestone: string | undefined;
    let project: string | undefined;
    let create = false;
    for (let index = 1; index < args.length; index += 1) {
        const flag = args[index];
        if (flag === '--create') {
            create = true;
            continue;
        }
        const value = args[index + 1];
        if (flag === '--title') {
            title = optionValue(flag, value);
            index += 1;
            continue;
        }
        if (flag === '--fields') {
            fieldsPath = optionValue(flag, value);
            index += 1;
            continue;
        }
        if (flag === '--milestone') {
            if (milestone !== undefined) {
                fail('duplicate option: --milestone');
            }
            milestone = optionValue(flag, value);
            index += 1;
            continue;
        }
        if (flag === '--project') {
            if (project !== undefined) {
                fail('duplicate option: --project');
            }
            project = optionValue(flag, value);
            if (/[",\r\n]/.test(project)) {
                fail('--project accepts one project title');
            }
            index += 1;
            continue;
        }
        fail(`unknown option: ${flag}`);
    }
    return { help: false, create, template, title, fieldsPath, milestone, project };
}

function optionValue(flag: string, value: string | undefined): string {
    if (value === undefined) {
        fail(`missing value for ${flag}`);
    }
    // A flag swallowing the next flag as its value is silent: the swallowed flag stops taking
    // effect, so `--milestone --create` files nothing and still exits 0.
    if (value.startsWith('--')) {
        fail(`missing value for ${flag}: ${value} is an option, not a value`);
    }
    const trimmed = value.trim();
    if (trimmed === '') {
        fail(`${flag} is empty`);
    }
    return trimmed;
}

function resolveOption(value: string, options: string[], id: string): string {
    const trimmed = value.trim();
    const match = options.find((option) => optionMatchesToken(option, trimmed));
    if (match === undefined) {
        fail(`invalid ${id}: ${trimmed}`);
    }
    return match;
}

function optionMatchesToken(option: string, token: string): boolean {
    if (option === token || option.startsWith(`${token} `) || option.startsWith(`${token} (`)) {
        return true;
    }
    return optionAliases(option).includes(token);
}

function optionAliases(option: string): string[] {
    return option
        .replace(/ \([^)]*\)\s*$/, '')
        .split(' / ')
        .map((part) => part.trim());
}

// A caller's own alias keeps its specificity (`knead`); anything else gets the option's key, so a whole
// dropdown label never lands inside `type(scope)`.
function titleScope(rawScope: string, option: string): string {
    const token = rawScope.trim();
    const aliases = optionAliases(option);
    return aliases.includes(token) ? token : (aliases[0] ?? token);
}

function nonempty(value: string | undefined): string | undefined {
    if (value === undefined) {
        return undefined;
    }
    return value.trim() === '' ? undefined : value;
}

function quotedScalar(yaml: string, key: string): string {
    const match = new RegExp(`^${key}:\\s*(".*")\\s*$`, 'm').exec(yaml);
    if (match?.[1] === undefined) {
        fail(`issue form missing ${key}`);
    }
    return JSON.parse(match[1]) as string;
}

function jsonScalar<Parsed>(yaml: string, key: string): Parsed {
    const match = new RegExp(`^${key}:\\s*(\\[[\\s\\S]*?\\])\\s*$`, 'm').exec(yaml);
    if (match?.[1] === undefined) {
        fail(`issue form missing ${key}`);
    }
    return JSON.parse(match[1]) as Parsed;
}

function plainScalar(yaml: string, key: string): string {
    const match = new RegExp(`^${key}:\\s*(.+)\\s*$`, 'm').exec(yaml);
    if (match?.[1] === undefined) {
        fail(`issue form missing ${key}`);
    }
    return unquote(match[1]);
}

function plainInBlock(block: string, key: string): string | undefined {
    const match = new RegExp(`^\\s+${key}:\\s*(.+)\\s*$`, 'm').exec(block);
    return match?.[1] === undefined ? undefined : match[1].trim();
}

function unquote(value: string): string {
    if (value.startsWith('"') && value.endsWith('"')) {
        return JSON.parse(value) as string;
    }
    return value;
}

function blockScalar(block: string, key: string): string | undefined {
    const match = new RegExp(`^(\\s+)${key}:\\s*\\|\\s*$`, 'm').exec(block);
    if (match === null || match.index === undefined || match[1] === undefined) {
        return undefined;
    }
    const keyIndent = match[1].length;
    const start = match.index + match[0].length;
    const rest = block.slice(start).replace(/^\n/, '');
    const lines: string[] = [];
    for (const line of rest.split('\n')) {
        const indent = line.match(/^ */)?.[0].length ?? 0;
        if (line.trim() !== '' && indent <= keyIndent) {
            break;
        }
        lines.push(line);
    }
    while (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop();
    }
    if (lines.length === 0) {
        return undefined;
    }
    const contentIndent = Math.min(
        ...lines.filter((line) => line.trim() !== '').map((line) => line.match(/^ */)?.[0].length ?? 0)
    );
    return lines.map((line) => line.slice(contentIndent)).join('\n');
}

function listScalar(block: string, key: string): string[] | undefined {
    const match = new RegExp(`^(\\s+)${key}:\\s*$`, 'm').exec(block);
    if (match === null || match.index === undefined || match[1] === undefined) {
        return undefined;
    }
    const keyIndent = match[1].length;
    const start = match.index + match[0].length;
    const rest = block.slice(start).replace(/^\n/, '');
    const items: string[] = [];
    for (const line of rest.split('\n')) {
        const indent = line.match(/^ */)?.[0].length ?? 0;
        if (line.trim() !== '' && indent <= keyIndent) {
            break;
        }
        const item = /^\s+- (.*)$/.exec(line);
        if (item?.[1] !== undefined) {
            items.push(unquote(item[1].trim()));
        }
    }
    return items.length > 0 ? items : undefined;
}

function fail(message: string): never {
    throw new Error(message);
}

export function readFields(source: string): Record<string, string> {
    const parsed: unknown = source.trimStart().startsWith('{')
        ? JSON.parse(source)
        : JSON.parse(readFileSync(source, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        fail('--fields must be a JSON object');
    }
    const fields: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
        fields[key] = fieldString(key, value);
    }
    return fields;
}

function fieldString(key: string, value: unknown): string {
    if (typeof value === 'string') {
        return value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
        return String(value);
    }
    if (typeof value === 'boolean') {
        return value ? 'true' : 'false';
    }
    return fail(`field ${key} must be a string`);
}

/**
 * gh picks the repository of a call without `--repo` from the caller checkout's git config, where a
 * `remote.<name>.gh-resolved` key any lane can write overrides the remote URL, so the create call
 * names the required repository itself.
 */
export function ghIssueCreateArgs(submission: IssueSubmission, metadata: IssueMetadata = {}): string[] {
    const args = [
        'issue',
        'create',
        '--repo',
        REQUIRED_REPOSITORY,
        '--title',
        submission.title,
        '--body',
        submission.body,
    ];
    for (const label of submission.labels) {
        args.push('--label', label);
    }
    if (metadata.milestone) {
        args.push('--milestone', metadata.milestone);
    }
    if (metadata.project) {
        args.push('--project', metadata.project);
    }
    return args;
}

/**
 * `gh issue create` is not atomic once `--project` is in play. `api.IssueCreate` rejects
 * `projectV2Ids` inside the `createIssue` mutation and attaches the project afterwards through
 * `UpdateProjectV2Items`; on that error it returns the issue *and* the error, and `create.go`
 * returns before printing the URL. So a nonzero exit with `--project` set does not mean nothing
 * was filed, and a blind retry files a duplicate.
 */
export function ghIssueCreateFailure(stderr: string, metadata: IssueMetadata): string {
    const reason = stderr.trim() || 'gh issue create failed';
    if (!metadata.project) {
        return reason;
    }
    return `${reason}\ngh attaches --project after the issue exists, so the issue may already have been created. Check the tracker before retrying.`;
}

/**
 * Filing is an irreversible public write, so the only way a test may exercise the path from parsed
 * flags to `gh` argv is through an injected runner. A test that mocks `node:child_process` instead
 * files a real issue the moment the mock stops intercepting, and nothing in the assertion notices.
 */
export type GhRunner = (args: string[]) => { status: number; stdout: string; stderr: string };

export const spawnGh: GhRunner = (args) => {
    const result = withGhChildLocation('gh', args, process.cwd(), process.env, (location) =>
        spawnSync('gh', args, { cwd: location.cwd, env: location.env, encoding: 'utf8' })
    );
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
};

function createIssue(
    submission: IssueSubmission,
    metadata: IssueMetadata,
    runGh: GhRunner
): { url: string; number: number } {
    const result = runGh(ghIssueCreateArgs(submission, metadata));
    if (result.status !== 0) {
        fail(ghIssueCreateFailure(result.stderr, metadata));
    }
    const url = result.stdout.trim();
    const issuesPrefix = `https://github.com/${REQUIRED_REPOSITORY}/issues/`;
    const digits = url.startsWith(issuesPrefix) ? url.slice(issuesPrefix.length) : '';
    const number = /^[1-9]\d*$/u.test(digits) ? Number(digits) : Number.NaN;
    if (!Number.isSafeInteger(number)) {
        fail(`gh issue create returned an unreadable url: ${url}`);
    }
    return { url, number };
}

export function runCli(argv: string[], runGh: GhRunner = spawnGh): number {
    try {
        const parsed = parseCliArgs(argv);
        if (parsed.help) {
            console.log(`Usage: ${USAGE}`);
            console.log('');
            console.log('Renders a tracker issue from .github/ISSUE_TEMPLATE using field ids as JSON.');
            console.log('--create files it with gh.');
            console.log('--milestone matches an open milestone by title, case-insensitively; a milestone');
            console.log('number does not resolve and nothing is filed. --project takes a project title.');
            return 0;
        }
        if (parsed.template === undefined || parsed.title === undefined || parsed.fieldsPath === undefined) {
            fail(`usage: ${USAGE}`);
        }
        const templatesDir = join(dirname(fileURLToPath(import.meta.url)), '..', '.github/ISSUE_TEMPLATE');
        const templatePath = resolveTemplatePath(templatesDir, parsed.template);
        if (
            isProject(parsed.project, FEATURES_PROJECT_PATTERN) &&
            NON_FEATURES_TEMPLATES.has(basename(templatePath, '.yml'))
        ) {
            fail(`${parsed.template} cannot target ${FEATURES_PROJECT}`);
        }
        const form = parseIssueForm(readFileSync(templatePath, 'utf8'));
        const submission = routeIssueSubmission(
            renderIssueSubmission(form, { title: parsed.title, fields: readFields(parsed.fieldsPath) }),
            parsed.project
        );
        if (!parsed.create) {
            process.stdout.write(`${JSON.stringify(submission, null, 2)}\n`);
            return 0;
        }
        const created = createIssue(submission, { milestone: parsed.milestone, project: parsed.project }, runGh);
        process.stdout.write(
            `${JSON.stringify({ ...created, title: submission.title, labels: submission.labels }, null, 2)}\n`
        );
        return 0;
    } catch (error) {
        console.error(error instanceof Error ? error.message : error);
        return 1;
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    process.exit(runCli(process.argv.slice(2)));
}
