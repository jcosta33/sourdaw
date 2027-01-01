import { REQUIRED_REPOSITORY } from '../githubAppIdentity.ts';
import { conventionalType, fail, type LaneChangeType } from '../prContract.ts';

import { normalizeAuthorModel } from './cli-args.ts';

import type {
    IssueTrackerRow,
    LabelRow,
    MetadataEditPlan,
    PublishLanePort,
    PublishMetadataFlags,
    PublishMetadataTarget,
    PullRequestLabelMetadata,
    PullRequestMergeability,
    PullRequestMetadataRow,
    ResolvedLane,
} from './contracts.ts';

export const MODEL_LABEL_COLOR = '8250df';

/**
 * The label name is the bare model token; no name prefix marks it as authorship. The fence that
 * keeps these labels out of inheritance and `--label` is the label description (`Authored by
 * <model>`), not the name.
 */
export function modelLabelName(model: string): string {
    return model;
}

/**
 * `--force` turns create into create-or-update, so this is the idempotent way to make sure the
 * label exists before any pull-request write references it. The shared color keeps the bare-name
 * authorship labels visually grouped now that no `model:` prefix does it.
 */
export function ensureModelLabelArgs(model: string): string[] {
    return [
        'label',
        'create',
        modelLabelName(model),
        '--repo',
        REQUIRED_REPOSITORY,
        '--color',
        MODEL_LABEL_COLOR,
        '--description',
        `Authored by ${model}`,
        '--force',
    ];
}

/**
 * `gh label create --force` updates whatever label already owns the name, so the label-creation
 * path must first prove the model token names no label the repository maintains: overwriting a
 * descriptive label's color and description would silently convert it into the authorship fence.
 * Names match case-insensitively because GitHub holds them unique that way. A same-named label
 * carrying the `Authored by ` description is the mechanism's own output, and an absent name
 * creates fresh — both proceed.
 */
function assertModelLabelNameAvailable(model: string, knownLabels: LabelRow[]): void {
    const collision = knownLabels.find(
        (label) => label.name.toLowerCase() === model.toLowerCase() && !isAuthorshipLabel(label)
    );
    if (collision !== undefined) {
        fail(
            `the model token "${model}" collides with an existing repository label; authorship labels ` +
                "never overwrite one; pick the model's exact public name"
        );
    }
}

function titleOf(value: unknown): string | undefined {
    if (typeof value === 'object' && value !== null && 'title' in value && typeof value.title === 'string') {
        return value.title;
    }
    return undefined;
}

const AUTHORED_BY_DESCRIPTION_PREFIX = 'Authored by ';

/** An authorship label is exactly one whose description begins `Authored by `. */
function isAuthorshipLabel(label: LabelRow): boolean {
    return label.description !== undefined && label.description.startsWith(AUTHORED_BY_DESCRIPTION_PREFIX);
}

/** One parser owns the defensive row shape; name-only readers project onto it. */
function labelRowsFromRow(labels: unknown[] | undefined): LabelRow[] {
    return (labels ?? []).flatMap((label) => {
        if (typeof label === 'string') {
            return [{ name: label }];
        }
        if (typeof label === 'object' && label !== null && 'name' in label && typeof label.name === 'string') {
            const description =
                'description' in label && typeof label.description === 'string' ? label.description : undefined;
            const row: LabelRow = { name: label.name };
            if (description !== undefined) {
                row.description = description;
            }
            return [row];
        }
        return [];
    });
}

function labelNamesFromRow(labels: unknown[] | undefined): string[] {
    return labelRowsFromRow(labels).map((row) => row.name);
}

export function trackerMetadataFromIssueRow(row: IssueTrackerRow): {
    milestoneTitle?: string;
    labels: LabelRow[];
} {
    const milestoneTitle = titleOf(row.milestone);
    const metadata: { milestoneTitle?: string; labels: LabelRow[] } = { labels: labelRowsFromRow(row.labels) };
    if (milestoneTitle !== undefined) {
        metadata.milestoneTitle = milestoneTitle;
    }
    return metadata;
}

export function openMilestoneTitlesFromRows(rows: unknown): string[] {
    if (!Array.isArray(rows)) {
        fail('open milestone lookup returned malformed data');
    }
    return rows.flatMap((row) => {
        const title = titleOf(row);
        return title === undefined ? [] : [title];
    });
}

/** The project titles carried by a pull request's `projectItems` row, deduped. */
export function projectTitlesFromRow(row: { projectItems?: unknown[] }): string[] {
    return [
        ...new Set(
            (row.projectItems ?? []).flatMap((item) => {
                const title = titleOf(item);
                return title === undefined ? [] : [title];
            })
        ),
    ];
}

/** `gh project list --format json` answers `{"projects":[...],"totalCount":N}`, not a bare array. */
export function projectTitlesFromListing(listing: unknown): string[] {
    if (
        typeof listing !== 'object' ||
        listing === null ||
        !('projects' in listing) ||
        !Array.isArray(listing.projects)
    ) {
        fail('project list returned malformed data');
    }
    return listing.projects.flatMap((project) => {
        const title = titleOf(project);
        return title === undefined ? [] : [title];
    });
}

export function mergeabilityFromPullRequestRow(row: { mergeable?: unknown }): PullRequestMergeability {
    if (row.mergeable === 'MERGEABLE') {
        return 'mergeable';
    }
    if (row.mergeable === 'CONFLICTING') {
        return 'conflicting';
    }
    return 'unknown';
}

export function pullRequestLabelMetadataFromRow(row: PullRequestMetadataRow): PullRequestLabelMetadata {
    const milestoneTitle = titleOf(row.milestone);
    const metadata: PullRequestLabelMetadata = {
        labels: labelNamesFromRow(row.labels),
        fencedAuthorLabels: labelRowsFromRow(row.labels)
            .filter(isAuthorshipLabel)
            .map((label) => label.name),
    };
    if (milestoneTitle !== undefined) {
        metadata.milestoneTitle = milestoneTitle;
    }
    return metadata;
}

/**
 * Flags match live titles case-insensitively, but the target must carry the canonical spelling the
 * tracker reports: a case-variant flag flowing through as typed would differ from what GitHub
 * stores, and every republish would re-edit the pull request.
 */
export function canonicalMilestoneTitle(title: string, openTitles: string[]): string {
    const canonical = openTitles.find((open) => open.toLowerCase() === title.toLowerCase());
    if (canonical === undefined) {
        fail(`--milestone "${title}" matches no open milestone in ${REQUIRED_REPOSITORY}`);
    }
    return canonical;
}

export function canonicalProjectTitle(title: string, knownTitles: string[]): string {
    const canonical = knownTitles.find((known) => known.toLowerCase() === title.toLowerCase());
    if (canonical === undefined) {
        fail(`--project "${title}" matches no project in gh project list for ${REQUIRED_REPOSITORY}'s owner`);
    }
    if (/[\r\n]/.test(canonical)) {
        return fail(
            `--project ${JSON.stringify(canonical)} contains a CR or LF line break; refusing a title gh cannot round-trip`
        );
    }
    return canonical;
}

/**
 * Resolves one `--label` value against the live label list case-insensitively, so the edit
 * carries the canonical spelling the tracker stores. A value that resolves to an authorship
 * label — its description begins `Authored by ` — refuses: the authorship label is `--model`'s
 * to set, and a flag spelling of it could only contradict the recorded model.
 */
export function canonicalLabelName(name: string, knownLabels: LabelRow[]): string {
    const canonical = knownLabels.find((known) => known.name.toLowerCase() === name.toLowerCase());
    if (canonical === undefined) {
        fail(`--label "${name}" matches no label in gh label list for ${REQUIRED_REPOSITORY}`);
    }
    if (isAuthorshipLabel(canonical)) {
        fail(
            `--label "${name}" names an authoring model; the authoring model is set with ` +
                '--model <model>, never --label'
        );
    }
    return canonical.name;
}

/**
 * `priority:` and the retired `status:` workflow labels never describe a pull request, so they are
 * dropped from inheritance; the native issue status is the workflow state. Authorship labels are
 * dropped too: the authorship namespace is no longer a name prefix but the `Authored by `
 * description, which `ensureModelLabel` is the only writer of, so such a label belongs to the
 * authoring-model mechanism alone — set from the recorded or flagged model, never inherited from
 * an issue. Triage labels need no exclusion: they are never inherited, because they do not appear
 * on issues.
 */
export function descriptiveLabelNames(labels: LabelRow[]): string[] {
    return labels
        .filter(
            (label) =>
                !isAuthorshipLabel(label) && !label.name.startsWith('priority:') && !label.name.startsWith('status:')
        )
        .map((label) => label.name);
}

const SUBJECT_TYPE_LABELS: ReadonlyMap<LaneChangeType, string> = new Map([
    ['feat', 'enhancement'],
    ['fix', 'bug'],
    ['docs', 'documentation'],
]);

/**
 * An explicit, deliberately small map: only the three conventional types whose meaning matches an
 * existing repository label. Every other type (chore, test, refactor, build, ...) names work that
 * is none of these, and guessing beyond the map would put wrong descriptors on pull requests. The
 * type is read by `conventionalType`, so only an allowed type of a whole conventional subject (the
 * breaking-change `!` included) can derive anything, and a `Map` lookup never reaches an object
 * prototype key such as `constructor`.
 */
export function derivedLabelFromSubject(subject: string): string | undefined {
    const type = conventionalType(subject);
    return type === undefined ? undefined : SUBJECT_TYPE_LABELS.get(type);
}

/**
 * gh's default page is 30; the repository's label set is far below this limit. The description
 * rides along because it is what the authorship fence reads.
 */
export function labelListArgs(): string[] {
    return ['label', 'list', '--repo', REQUIRED_REPOSITORY, '--limit', '200', '--json', 'name,description'];
}

export function labelRowsFromListing(rows: unknown): LabelRow[] {
    if (!Array.isArray(rows)) {
        fail('repository label list returned malformed data');
    }
    return labelRowsFromRow(rows);
}

/**
 * The missing pieces plus the superseded fences, so a rerun after a partial metadata write
 * converges without churning what a previous publish already set. `undefined` means the pull
 * request already carries the whole target and no `gh pr edit` is issued at all.
 *
 * Removals are fence-derived only: a label leaves the plan's crosshairs by carrying the
 * `Authored by ` description, never by name, so a descriptive label that merely shares a
 * model's name is never removed. The current model's own fence is kept by name equality.
 */
export function metadataEditPlan(
    target: PublishMetadataTarget,
    current: PullRequestLabelMetadata & { projectTitles?: string[] }
): MetadataEditPlan | undefined {
    const currentModelLabel = modelLabelName(target.model).toLowerCase();
    const removeLabels = current.fencedAuthorLabels.filter((label) => label.toLowerCase() !== currentModelLabel);
    const addLabels = target.labels.filter((label) => !current.labels.includes(label));
    const milestoneTitle =
        target.milestoneTitle !== undefined && current.milestoneTitle !== target.milestoneTitle
            ? target.milestoneTitle
            : undefined;
    const currentProjectTitles = current.projectTitles ?? [];
    const addProjectTitles = target.projectTitles.filter((title) => !currentProjectTitles.includes(title));
    if (
        addLabels.length === 0 &&
        removeLabels.length === 0 &&
        milestoneTitle === undefined &&
        addProjectTitles.length === 0
    ) {
        return undefined;
    }
    const plan: MetadataEditPlan = { addLabels, removeLabels, addProjectTitles };
    if (milestoneTitle !== undefined) {
        plan.milestoneTitle = milestoneTitle;
    }
    return plan;
}

/**
 * Labels and milestone are the author App's metadata to write. `--add-project` needs the operator
 * credential and travels in its own edit, so mixing it in here would fail the whole edit and leave
 * the labels unapplied too.
 */
export function applyPullRequestMetadataArgs(number: number, plan: MetadataEditPlan): string[] {
    const args = [
        'pr',
        'edit',
        String(number),
        '--repo',
        REQUIRED_REPOSITORY,
        ...plan.addLabels.flatMap((label) => ['--add-label', label]),
        ...plan.removeLabels.flatMap((label) => ['--remove-label', label]),
    ];
    if (plan.milestoneTitle !== undefined) {
        args.push('--milestone', plan.milestoneTitle);
    }
    return args;
}

/**
 * pflag parses one `--add-project` value as a CSV StringSlice record. Quote titles containing a
 * comma or quote, and double embedded quotes, so the resolved title round-trips as exactly one
 * project; a raw comma would hand gh two projects. Titles containing CR or LF never reach this
 * encoding: resolution refuses them before any metadata write because Go's CSV reader normalizes
 * CRLF to LF and could not round-trip the live title.
 */
export function csvStringSliceField(title: string): string {
    if (title === '' || /[",]/.test(title)) {
        return `"${title.replaceAll('"', '""')}"`;
    }
    return title;
}

export function addPullRequestProjectsArgs(number: number, titles: string[]): string[] {
    return [
        'pr',
        'edit',
        String(number),
        '--repo',
        REQUIRED_REPOSITORY,
        ...titles.flatMap((title) => ['--add-project', csvStringSliceField(title)]),
    ];
}

/**
 * The metadata a publication must leave on its pull request, or `undefined` when this lane's pull
 * request is not `lane:publish`'s to decorate: a legacy lane publishes without an explicit
 * `--model` exactly as it always did, because its pull request predates this mechanism and the
 * flag is the one thing that proves the operator wants it applied anyway.
 *
 * The model resolution order is the contract: an explicit `--model` wins and is persisted for
 * later runs; otherwise the value `lane:open` recorded for the branch is used; a conforming lane
 * with neither fails closed rather than pushing an unattributed pull request. The resolved
 * model's label name is then proven free against the live label list, so the `--force` label
 * creation can only ever create fresh or update the mechanism's own label. Milestone comes from
 * the lane's issue, and `--milestone` overrides it after validation against live tracker state —
 * left unset rather than forced onto the pull request. Descriptive labels come from the same
 * issue read (minus the retired issue-workflow namespaces and authorship labels), or on an
 * issueless lane from the conventional subject, and `--label` adds more by live canonical name;
 * unlike authorship labels they are never created on demand. Explicit `--project` titles are the
 * only project source: they resolve case-insensitively against the live owner listing through the
 * verified operator credential, never from the issue or the subject type. The model record is
 * written only after every validation here has passed, so a refused run leaves the shared git
 * config untouched.
 *
 * `subject` is the pull request's effective title: an explicit replacement, otherwise the frozen
 * existing title or newest non-merge lane subject on a fresh create. A follow-up commit alone must
 * not re-derive the label. A manually retitled,
 * non-conventional title derives nothing. It is `undefined` for a legacy lane, whose title is not
 * this script's to derive, so a legacy lane derives neither a label nor a milestone.
 */
export function resolvePublishMetadata(
    lane: ResolvedLane,
    laneIssue: number | undefined,
    subject: string | undefined,
    flags: PublishMetadataFlags | undefined,
    port: PublishLanePort
): PublishMetadataTarget | undefined {
    const flaggedModel = flags?.model;
    if (lane.legacy && flaggedModel === undefined) {
        if (flags?.milestone !== undefined || flags?.projects !== undefined || flags?.labels !== undefined) {
            fail('metadata flags require --model on a legacy lane; its pull request predates lane:publish');
        }
        return undefined;
    }
    const model = flaggedModel !== undefined ? flaggedModel : readRecordedAuthorModel(lane.branch, port);
    const inherited = laneIssue === undefined ? undefined : port.readIssueTrackerMetadata(laneIssue);
    const milestoneTitle = resolveMilestoneTitle(flags?.milestone, inherited?.milestoneTitle, port);
    const projectTitles = resolveExplicitProjectTitles(flags?.projects, port);
    // One label-list read serves both the label-creation collision guard and `--label`
    // canonicalization; the collision guard needs it on every conforming publish, flags or not.
    const knownLabels = port.knownLabels();
    assertModelLabelNameAvailable(model, knownLabels);
    const descriptive = resolveDescriptiveLabels(inherited?.labels, subject, flags?.labels, knownLabels);
    if (flaggedModel !== undefined) {
        port.saveAuthorModel(lane.branch, model);
    }
    const target: PublishMetadataTarget = {
        model,
        // The Set is structural defense-in-depth, not an independently observable fence: with the
        // inheritance filter and the flag refusal above, no descriptive source can produce an
        // authorship label (one whose description begins `Authored by `, the only spelling
        // `ensureModelLabel` writes), so this dedupe backs those two fences rather than gating
        // anything a test could reach on its own — which is why no dedicated test pins it.
        labels: [...new Set([modelLabelName(model), ...descriptive])],
        projectTitles,
    };
    if (milestoneTitle !== undefined) {
        target.milestoneTitle = milestoneTitle;
    }
    return target;
}

function resolveMilestoneTitle(
    flaggedTitle: string | undefined,
    inheritedTitle: string | undefined,
    port: PublishLanePort
): string | undefined {
    if (flaggedTitle !== undefined) {
        return canonicalMilestoneTitle(flaggedTitle, port.openMilestoneTitles());
    }
    if (inheritedTitle === undefined) {
        return undefined;
    }
    const openTitles = port.openMilestoneTitles();
    if (openTitles.some((open) => open.toLowerCase() === inheritedTitle.toLowerCase())) {
        return inheritedTitle;
    }
    // An issue can hold a milestone that has since closed; publishing must not resurrect it.
    port.log(
        `milestone "${inheritedTitle}" on the lane's issue is no longer open; ` +
            'leaving the pull request milestone unset'
    );
    return undefined;
}

/**
 * Descriptive labels from three sources, unioned and deduped: the bound issue's labels minus the
 * issue-workflow namespaces and authorship labels, one type label derived from the pull request's
 * effective title on an issueless lane, and canonicalized `--label` flags. Only authorship labels
 * are ever created on demand; descriptive labels must already exist — the live-list validation
 * enforces it for flags, and the other two sources carry names the repository already issued (the
 * issue wears its labels, and the derived three are repository staples). A `--label` that
 * resolves to an authorship label refuses: the authorship label is `--model`'s to set, and a
 * flag spelling of it could only contradict the recorded model.
 */
function resolveDescriptiveLabels(
    inheritedLabels: LabelRow[] | undefined,
    subject: string | undefined,
    flaggedLabels: string[] | undefined,
    knownLabels: LabelRow[]
): string[] {
    const carried: string[] = [];
    if (inheritedLabels !== undefined) {
        carried.push(...descriptiveLabelNames(inheritedLabels));
    } else if (subject !== undefined) {
        const derived = derivedLabelFromSubject(subject);
        if (derived !== undefined) {
            carried.push(derived);
        }
    }
    if (flaggedLabels === undefined) {
        return [...new Set(carried)];
    }
    const canonical = flaggedLabels.map((name) => canonicalLabelName(name, knownLabels));
    return [...new Set([...carried, ...canonical])];
}

function resolveExplicitProjectTitles(flaggedTitles: string[] | undefined, port: PublishLanePort): string[] {
    if (flaggedTitles === undefined || flaggedTitles.length === 0) {
        return [];
    }
    let knownTitles: string[];
    try {
        knownTitles = port.knownProjectTitles();
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return fail(
            `cannot list the owner's projects with the verified operator credential (${reason}); ` +
                'an explicit --project link requires that credential'
        );
    }
    const canonical = flaggedTitles.map((title) => canonicalProjectTitle(title, knownTitles));
    return [...new Set(canonical)];
}

function readRecordedAuthorModel(branch: string, port: PublishLanePort): string {
    const recorded = port.readAuthorModel(branch);
    if (recorded === undefined) {
        fail(
            `${branch} has no authoring model on record; backfill it with pnpm lane:publish --model <model>, ` +
                'the lowercase public name of the model itself, e.g. glm-5.3-flash'
        );
    }
    return normalizeAuthorModel(recorded);
}

/**
 * Metadata assertion is convergent, not transactional: the pull request already exists by the time
 * this runs, so a failure here leaves a publishable pull request that a rerun completes. Reading
 * current state first keeps a rerun — or a later publish of the same head — from churning metadata
 * that is already right.
 */
export function assertPullRequestMetadata(number: number, target: PublishMetadataTarget, port: PublishLanePort): void {
    const current = port.readPullRequestMetadata(number);
    const projectTitles = target.projectTitles.length === 0 ? [] : port.readPullRequestProjectTitles(number);
    const plan = metadataEditPlan(target, { ...current, projectTitles });
    if (plan === undefined) {
        return;
    }
    try {
        port.applyPullRequestMetadata(number, plan);
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        fail(
            `could not assert metadata on pull request #${number}: ${reason}; the pull request exists, and ` +
                'rerunning pnpm lane:publish re-asserts its metadata safely'
        );
    }
}
