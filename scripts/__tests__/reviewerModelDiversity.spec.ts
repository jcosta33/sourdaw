import { describe, expect, it } from 'vitest';

import { ORCHESTRATOR_USER_NODE_ID, REVIEWER_BOT_NODE_ID } from '../githubAppIdentity';
import { parseReviewDocument } from '../publishReview';
import { assertReviewerModelDiversity, authorMatchedReviewerModels } from '../reviewerModelDiversity';

describe('reviewer-model diversity enforcement', () => {
    const baseDocument = {
        format: 'compact-v1' as const,
        event: 'APPROVE' as const,
        body: 'The change holds: the repair action is admitted through the gate while it holds.',
        comments: [],
        evidence: {
            headSha: 'a'.repeat(40),
            claims: [
                {
                    observable: 'The repair action dispatches through the mutation gate',
                    verification:
                        'pnpm test:run src/modules/Project/handlers/project/__tests__/handleRepairProjectData.spec.ts',
                    observed: 'all tests pass',
                },
            ],
        },
    };

    it('reports a missing reviewerModel so the diversity check cannot be silently skipped', () => {
        const document = parseReviewDocument(baseDocument);
        expect(document.reviewerModel).toBeUndefined();
    });

    it('carries the reviewerModel through parsing when present', () => {
        const document = parseReviewDocument({ ...baseDocument, reviewerModel: 'glm-5.3-flash' });
        expect(document.reviewerModel).toBe('glm-5.3-flash');
    });

    it('carries the reviewerModel through REQUEST_CHANGES parsing too', () => {
        const document = parseReviewDocument({
            event: 'REQUEST_CHANGES',
            body: 'Blocking comment below.',
            comments: [
                {
                    path: 'src/example.ts',
                    line: 1,
                    side: 'RIGHT',
                    defect: 'The null check is inverted.',
                    consequence: 'The gate never opens.',
                    done: 'Fix the comparison.',
                },
            ],
            reviewerModel: 'glm-5.3-flash',
        });
        expect(document.reviewerModel).toBe('glm-5.3-flash');
    });

    it('carries a single-line modelExhaustion through parsing and omits it when absent', () => {
        const document = parseReviewDocument({
            ...baseDocument,
            reviewerModel: 'glm-5.3',
            modelExhaustion: ' every other harness is logged out ',
        });
        expect(document.modelExhaustion).toBe('every other harness is logged out');
        expect(parseReviewDocument(baseDocument).modelExhaustion).toBeUndefined();
    });

    it('refuses a blank or multi-line modelExhaustion instead of trimming it silent', () => {
        expect(() => parseReviewDocument({ ...baseDocument, modelExhaustion: '   ' })).toThrow(
            /modelExhaustion must be one non-empty line/u
        );
        expect(() => parseReviewDocument({ ...baseDocument, modelExhaustion: 'first\nsecond' })).toThrow(
            /modelExhaustion must be one non-empty line/u
        );
        expect(() => parseReviewDocument({ ...baseDocument, modelExhaustion: 'first\rsecond' })).toThrow(
            /modelExhaustion must be one non-empty line/u
        );
        expect(() => parseReviewDocument({ ...baseDocument, modelExhaustion: 'first\u2028second' })).toThrow(
            /modelExhaustion must be one non-empty line/u
        );
        expect(() => parseReviewDocument({ ...baseDocument, modelExhaustion: 'first\u2029second' })).toThrow(
            /modelExhaustion must be one non-empty line/u
        );
    });

    it('refuses a non-string modelExhaustion with the framed message', () => {
        expect(() => parseReviewDocument({ ...baseDocument, modelExhaustion: 5 })).toThrow(
            /modelExhaustion must be a string/u
        );
        expect(() => parseReviewDocument({ ...baseDocument, modelExhaustion: null })).toThrow(
            /modelExhaustion must be a string/u
        );
    });
});

describe('assertReviewerModelDiversity', () => {
    const authorLabel = { name: 'gpt-6-luna', description: 'Authored by gpt-6-luna' };

    it('exempts the orchestrator acceptance identity entirely', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: ORCHESTRATOR_USER_NODE_ID,
                authorLabels: [authorLabel],
                document: { body: 'The change held.' },
            })
        ).not.toThrow();
    });

    it('refuses a missing reviewer model for the reviewer bot', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: { body: 'The change held.' },
            })
        ).toThrow(/must carry reviewerModel/u);
    });

    it('refuses when the reviewer model equals the fence-identified authoring model', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [{ name: 'bug', description: 'Something is broken' }, authorLabel],
                document: { reviewerModel: ' gpt-6-luna ', body: 'The change held.' },
            })
        ).toThrow(/matches one of the PR's authoring models/u);
    });

    it('refuses when the reviewer model matches any fenced authoring model, not just the first', () => {
        // The check reads the live label set: a pull request last republished before the fence
        // reconciliation (#4296), or an unconverged partial metadata write, can still wear
        // several fences, so matching any fence present must refuse.
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [
                    { name: 'gpt-6-luna', description: 'Authored by gpt-6-luna' },
                    { name: 'bug', description: 'Something is broken' },
                    { name: 'gpt-5.6-terra', description: 'Authored by gpt-5.6-terra' },
                ],
                document: { reviewerModel: 'gpt-5.6-terra', body: 'The change held.' },
            })
        ).toThrow(/matches one of the PR's authoring models/u);
    });

    it('refuses a reviewer model differing from the authoring model only by case or width', () => {
        for (const reviewerModel of ['GPT-6-Luna', 'ｇｐｔ-6-luna']) {
            expect(() =>
                assertReviewerModelDiversity({
                    actorNodeId: REVIEWER_BOT_NODE_ID,
                    authorLabels: [authorLabel],
                    document: { reviewerModel, body: 'The change held.' },
                })
            ).toThrow(/matches one of the PR's authoring models/u);
        }
    });

    it.each([
        ['a zero-width space inside', 'gpt-6\u200B-luna'],
        ['a trailing variation selector', 'gpt-6-luna\uFE0F'],
        ['a space inside', 'gpt-6 luna'],
        ['a combining grapheme joiner', 'gpt-6-lu\u034Fna'],
    ])('refuses a summary reviewer model spelled with %s', (_name, reviewerModel) => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: { reviewerModel, body: 'The change held.' },
            })
        ).toThrow(/review\.json reviewerModel is not a lane model name/u);
    });

    it('refuses a draw reviewer model spelled with an invisible character', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: {
                    reviewerModel: 'glm-5.3',
                    body: 'The change held.',
                    draws: [
                        { stance: 'lost identity', reviewerModel: 'glm-5.3', tier: 'standard' },
                        { stance: 'forged input', reviewerModel: 'gpt-6-luna\u200D', tier: 'standard' },
                    ],
                },
            })
        ).toThrow(/review\.json draws\[1\]\.reviewerModel is not a lane model name/u);
    });

    it.each(['GLM-5.3', 'claude-sonnet-4.5', 'gpt-6-luna', ' glm-5.3-flash '])(
        'admits the lane model spelling %s',
        (reviewerModel) => {
            expect(() =>
                assertReviewerModelDiversity({
                    actorNodeId: REVIEWER_BOT_NODE_ID,
                    authorLabels: [{ name: 'other-1', description: 'Authored by other-1' }],
                    document: { reviewerModel, body: 'The change held.' },
                })
            ).not.toThrow();
        }
    );

    it('admits the same-model fallback when the body names the reviewer model in another case', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [{ name: 'glm-5.3', description: 'Authored by glm-5.3' }],
                document: {
                    reviewerModel: 'glm-5.3',
                    modelExhaustion: 'every other harness on this machine is logged out',
                    body: 'Reviewed on GLM-5.3 under the same-model fallback.',
                },
            })
        ).not.toThrow();
    });

    it('passes when the reviewer model differs from the authoring model', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: { reviewerModel: 'gpt-5.6-terra', body: 'The change held.' },
            })
        ).not.toThrow();
    });

    it('treats labels without the Authored-by fence as not-comparable', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [{ name: 'gpt-6-luna' }, { name: 'bug', description: 'Something is broken' }],
                document: { reviewerModel: 'gpt-6-luna', body: 'The change held.' },
            })
        ).not.toThrow();
    });

    it('admits the same-model fallback when exhaustion is recorded and the body names the reviewer model', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: {
                    reviewerModel: 'gpt-6-luna',
                    modelExhaustion: 'every other harness on this machine is logged out or broken',
                    body: 'Reviewed on gpt-6-luna under the same-model fallback after every other harness was unavailable.',
                },
            })
        ).not.toThrow();
    });

    it('refuses the same-model review without a recorded exhaustion', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: { reviewerModel: 'gpt-6-luna', body: 'Reviewed on gpt-6-luna.' },
            })
        ).toThrow(/matches one of the PR's authoring models/u);
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: { reviewerModel: 'gpt-6-luna', modelExhaustion: '   ', body: 'Reviewed on gpt-6-luna.' },
            })
        ).toThrow(/matches one of the PR's authoring models/u);
    });

    it('refuses the fallback when the published body does not name the reviewer model', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: {
                    reviewerModel: 'gpt-6-luna',
                    modelExhaustion: 'every other harness on this machine is logged out or broken',
                    body: 'The change held under attack.',
                },
            })
        ).toThrow(/naming the reviewer model/u);
    });

    it('refuses the fallback when the body names only a longer model sharing the prefix', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: {
                    reviewerModel: 'gpt-6-luna',
                    modelExhaustion: 'every other harness on this machine is logged out or broken',
                    body: 'Reviewed on gpt-6-luna-pro under the same-model fallback.',
                },
            })
        ).toThrow(/naming the reviewer model/u);
    });

    it('admits the fallback when the body names the reviewer model as a standalone token', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: {
                    reviewerModel: 'gpt-6-luna',
                    modelExhaustion: 'every other harness on this machine is logged out or broken',
                    body: 'Same-model fallback: reviewed on gpt-6-luna, with gpt-5.6-terra unavailable.',
                },
            })
        ).not.toThrow();
    });

    it('admits the fallback when the standalone naming follows an embedded occurrence', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: {
                    reviewerModel: 'gpt-6-luna',
                    modelExhaustion: 'every other harness on this machine is logged out or broken',
                    body: 'gpt-6-luna-pro was unavailable; fell back to gpt-6-luna for this review',
                },
            })
        ).not.toThrow();
    });

    it('refuses the fallback when the only occurrence extends the model with a token character', () => {
        for (const body of [
            'only gpt-6-luna.1 was named',
            'only gpt-6-luna+edge was named',
            'only xgpt-6-luna was named',
        ]) {
            expect(() =>
                assertReviewerModelDiversity({
                    actorNodeId: REVIEWER_BOT_NODE_ID,
                    authorLabels: [authorLabel],
                    document: {
                        reviewerModel: 'gpt-6-luna',
                        modelExhaustion: 'every other harness on this machine is logged out or broken',
                        body,
                    },
                })
            ).toThrow(/naming the reviewer model/u);
        }
    });

    it('ignores a recorded exhaustion when the reviewer model already differs', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: {
                    reviewerModel: 'gpt-5.6-terra',
                    modelExhaustion: 'stale field from an earlier round',
                    body: 'The change held under attack.',
                },
            })
        ).not.toThrow();
    });
});

describe('assertReviewerModelDiversity draw records', () => {
    const authorLabel = { name: 'gpt-6-luna', description: 'Authored by gpt-6-luna' };

    it('refuses a draw on an authoring model when the document carries no exhaustion', () => {
        // The document reviewer model differs from every author, so only the draw can trip the rule.
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: {
                    reviewerModel: 'claude-sonnet-4.5',
                    body: 'The change held.',
                    draws: [
                        { stance: 'test-validity', reviewerModel: 'claude-sonnet-4.5' },
                        { stance: 'correctness', reviewerModel: 'gpt-6-luna' },
                    ],
                },
            })
        ).toThrow(/reviewer model "gpt-6-luna" matches one of the PR's authoring models/u);
    });

    it('refuses a disclosed authoring-model draw whose model the body never names', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: {
                    reviewerModel: 'claude-sonnet-4.5',
                    modelExhaustion: 'every other harness was down',
                    body: 'The change held.',
                    draws: [{ stance: 'correctness', reviewerModel: 'gpt-6-luna' }],
                },
            })
        ).toThrow(/naming the reviewer model "gpt-6-luna"/u);
    });

    it('admits draws whose models differ from every authoring model without exhaustion', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: {
                    reviewerModel: 'claude-sonnet-4.5',
                    body: 'The change held.',
                    draws: [
                        { stance: 'correctness', reviewerModel: 'claude-sonnet-4.5' },
                        { stance: 'test-validity', reviewerModel: 'gpt-5.6-terra' },
                    ],
                },
            })
        ).not.toThrow();
    });

    it('admits an authoring-model draw disclosed by the document exhaustion and named in the body', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [authorLabel],
                document: {
                    reviewerModel: 'claude-sonnet-4.5',
                    modelExhaustion: 'every other harness was down for the correctness draw',
                    body: 'Correctness fell back to gpt-6-luna, the only harness left; the change held.',
                    draws: [
                        { stance: 'test-validity', reviewerModel: 'claude-sonnet-4.5' },
                        { stance: 'correctness', reviewerModel: 'gpt-6-luna' },
                    ],
                },
            })
        ).not.toThrow();
    });
});

describe('fresh review model cost ceiling', () => {
    function admit(reviewerModel: string, draws?: { stance: string; reviewerModel: string; tier: string }[]): void {
        assertReviewerModelDiversity({
            actorNodeId: REVIEWER_BOT_NODE_ID,
            authorLabels: [{ name: 'gpt-6.1-sol', description: 'Authored by gpt-6.1-sol' }],
            document: { reviewerModel, body: 'The boundary held under attack.', draws },
        });
    }

    it('checks every draw even when the summary and preceding draw are affordable', () => {
        expect(() =>
            admit('gpt-6-luna', [
                { stance: 'lost identity', reviewerModel: 'claude-haiku-4-5', tier: 'economy' },
                { stance: 'lost head binding', reviewerModel: 'gpt-6.1-sol', tier: 'strongest' },
            ])
        ).toThrow(/draws\[1\].*economy or standard/u);
    });

    it('admits model diversity across affordable economy and standard draws', () => {
        expect(() =>
            admit('gpt-6-luna', [
                { stance: 'lost identity', reviewerModel: 'claude-haiku-4-5', tier: 'economy' },
                { stance: 'lost head binding', reviewerModel: 'gpt-5.6-terra', tier: 'standard' },
            ])
        ).not.toThrow();
    });

    it('refuses strongest metadata on an affordable model instead of relabeling its tier', () => {
        expect(() =>
            admit('gpt-6-luna', [{ stance: 'lost identity', reviewerModel: 'gpt-6-luna', tier: 'strongest' }])
        ).toThrow(/economy or standard/u);
    });

    it('does not let modelExhaustion waive the cost ceiling', () => {
        expect(() =>
            assertReviewerModelDiversity({
                actorNodeId: REVIEWER_BOT_NODE_ID,
                authorLabels: [{ name: 'gpt-6.1-sol', description: 'Authored by gpt-6.1-sol' }],
                document: {
                    reviewerModel: 'gpt-6.1-sol',
                    body: 'Reviewed on gpt-6.1-sol after other models were unavailable.',
                    modelExhaustion: 'All permitted review models were unavailable.',
                    draws: [{ stance: 'lost identity', reviewerModel: 'gpt-6.1-sol', tier: 'strongest' }],
                },
            })
        ).toThrow(/economy or standard/u);
    });
});

describe('authorMatchedReviewerModels', () => {
    const authorLabel = { name: 'gpt-6-luna', description: 'Authored by gpt-6-luna' };

    it('collects the summary and draw models that match an authoring fence in normalised form', () => {
        expect(
            authorMatchedReviewerModels(
                {
                    reviewerModel: 'GPT-6-Luna',
                    draws: [
                        { stance: 'correctness', reviewerModel: 'claude-sonnet-4.5' },
                        { stance: 'test-validity', reviewerModel: 'gpt-6-luna' },
                    ],
                },
                [authorLabel]
            )
        ).toEqual(new Set(['gpt-6-luna']));
    });

    it('matches nothing for a descriptive bare label name or a differently named model', () => {
        expect(
            authorMatchedReviewerModels(
                {
                    reviewerModel: 'claude-sonnet-4.5',
                    draws: [{ stance: 'correctness', reviewerModel: 'gpt-6-luna-pro' }],
                },
                [{ name: 'gpt-6-luna' }, authorLabel]
            )
        ).toEqual(new Set());
    });

    it('matches a summary reviewer model that reuses an authoring model with no matching draw', () => {
        expect(
            authorMatchedReviewerModels(
                {
                    reviewerModel: 'gpt-6-luna',
                    draws: [{ stance: 'correctness', reviewerModel: 'claude-sonnet-4.5' }],
                },
                [authorLabel]
            )
        ).toEqual(new Set(['gpt-6-luna']));
    });
});
