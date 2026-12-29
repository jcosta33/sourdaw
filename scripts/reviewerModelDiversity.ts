/** Fresh reviewer-model admission and advisory. Same-model draws are admitted; opted-in governing
 * bases require distinct head-bound blind session receipts. Actual reviewer isolation remains an
 * operator duty.
 */
import { ORCHESTRATOR_USER_NODE_ID } from './githubAppIdentity.ts';

export type AuthorshipLabel = { name: string; description?: string };

/** Matches the fence `publishLane.ts` writes; names alone never mark authorship. */
function authorModelFromLabel(label: AuthorshipLabel): string | undefined {
    if (typeof label.description !== 'string' || !label.description.startsWith('Authored by ')) {
        return undefined;
    }
    return label.description.slice('Authored by '.length);
}

/** The review-document fields reviewer-model admission and its advisory read; structural so specs
 * pass plain objects.
 */
export type ReviewerModelDocument = {
    reviewerModel?: string;
    draws?: readonly {
        stance: string;
        reviewerModel: string;
        tier?: string;
        session?: { id: string; headSha: string };
    }[];
};

/** Fresh publication alone calls this; canonical historical parsers retain every recorded tier. */
export function assertReviewModelEligible(_model: string, label: string, tier?: string): void {
    if (tier !== undefined && tier !== 'economy' && tier !== 'standard') {
        fail(`${label} must use economy or standard review tier; strongest is historical metadata only`);
    }
}

function authorModelsFromLabels(authorLabels: readonly AuthorshipLabel[]): string[] {
    return authorLabels.flatMap((label) => {
        const model = authorModelFromLabel(label);
        return model === undefined ? [] : [reviewModelToken(model)];
    });
}

function matchingReviewerModels(
    document: Pick<ReviewerModelDocument, 'reviewerModel' | 'draws'>,
    authorModels: readonly string[]
): Set<string> {
    const models = [document.reviewerModel, ...(document.draws ?? []).map((draw) => draw.reviewerModel)].filter(
        (model): model is string => model !== undefined
    );
    return new Set(models.map(reviewModelToken).filter((model) => authorModels.includes(model)));
}

/** The normalised reviewer-model tokens the document uses that match one of the PR's authoring fences. */
export function authorMatchedReviewerModels(
    document: Pick<ReviewerModelDocument, 'reviewerModel' | 'draws'>,
    authorLabels: readonly AuthorshipLabel[]
): Set<string> {
    return matchingReviewerModels(document, authorModelsFromLabels(authorLabels));
}

/** Admits a fresh reviewer publication; a same-model choice is reported separately as advisory. */
export function assertReviewerModelAdmission(input: {
    actorNodeId: string;
    authorLabels: readonly AuthorshipLabel[];
    document: ReviewerModelDocument;
    blindSessions?: () => { head: string } | undefined;
}): void {
    if (input.actorNodeId === ORCHESTRATOR_USER_NODE_ID) {
        return;
    }
    const reviewerModel = input.document.reviewerModel;
    if (reviewerModel === undefined || reviewerModel.trim() === '') {
        fail(
            'review.json must carry reviewerModel (the model that performed the review stance, ' +
                'e.g. "gpt-6-luna")'
        );
    }
    assertLaneModelSpelling(reviewerModel, 'review.json reviewerModel');
    for (const [index, draw] of (input.document.draws ?? []).entries()) {
        const label = `review.json draws[${index}].reviewerModel`;
        assertReviewModelEligible(draw.reviewerModel, label, draw.tier);
        assertLaneModelSpelling(draw.reviewerModel, label);
    }
    const authorModels = authorModelsFromLabels(input.authorLabels);
    // Every fenced label names a model some lane publish declared as the author. A republish
    // reconciles the fence: the publisher's metadata edit removes every superseded authorship
    // label (#4296), so the set the pull request wears names the model its latest publish
    // declared. A matching reviewer model affects the advisory and any opted-in blind-session controls.
    const matchingModels = matchingReviewerModels(input.document, authorModels);
    if (matchingModels.size === 0) {
        return;
    }
    const blindSessions = input.blindSessions?.();
    if (blindSessions !== undefined) {
        const draws = input.document.draws ?? [];
        if (
            authorModels.includes(reviewModelToken(reviewerModel)) &&
            !draws.some((draw) => reviewModelToken(draw.reviewerModel) === reviewModelToken(reviewerModel))
        ) {
            fail('same-model review summary must be represented by a completed draw');
        }
        const ids = new Set<string>();
        for (const draw of draws) {
            if (draw.session === undefined || draw.session.headSha !== blindSessions.head || ids.has(draw.session.id)) {
                fail('same-model review requires distinct private sessions bound to the reviewed head');
            }
            ids.add(draw.session.id);
        }
    }
}

/** A non-blocking advisory when a recorded reviewer or draw model matches an authoring fence. */
export function reviewerModelAdvisory(
    document: Pick<ReviewerModelDocument, 'reviewerModel' | 'draws'>,
    authorLabels: readonly AuthorshipLabel[]
): string | undefined {
    const matched = [...matchingReviewerModels(document, authorModelsFromLabels(authorLabels))].sort();
    if (matched.length === 0) {
        return undefined;
    }
    return (
        `reviewer-model-advisory: reviewer model(s) ${matched.join(', ')} are among this pull request's ` +
        'authoring models; a different reviewer model is preferred when available'
    );
}

/**
 * The lane `--model` grammar, copied from `AUTHOR_MODEL_PATTERN` in `scripts/openLane.ts`: importing
 * the lane opener would pull its git and filesystem graph into the review closure.
 */
const LANE_MODEL_PATTERN = /^[a-z0-9][a-z0-9.+-]{0,39}$/u;

/**
 * A reviewer model outside the lane grammar after normalisation cannot be compared with an authoring
 * label: an invisible or separator character would make the author's own model read as another.
 */
function assertLaneModelSpelling(model: string, label: string): void {
    if (!LANE_MODEL_PATTERN.test(reviewModelToken(model))) {
        fail(
            `${label} is not a lane model name: after NFKC, trim and lowercase it must match ` +
                `${LANE_MODEL_PATTERN.source} (no spaces, invisible or combining characters)`
        );
    }
}

/** Case and compatibility-width spellings of one model name one model. */
export function reviewModelToken(model: string): string {
    return model.normalize('NFKC').trim().toLowerCase();
}

function fail(message: string): never {
    throw new Error(message);
}
