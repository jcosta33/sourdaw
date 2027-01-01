import { describe, expect, it } from 'vitest';

import {
    addPullRequestProjectsArgs,
    canonicalProjectTitle,
    modelLabelName,
    projectListArgs,
    projectTitlesFromListing,
    projectTitlesFromRow,
    publishLane,
    pullRequestProjectItemsArgs,
} from '../publishLane.ts';

import {
    CLEANUP_LANE,
    DEFAULT_SUMMARY,
    TEST_INSTRUCTIONS,
    fakePort,
    otherAuthorLanes,
    worktree,
} from './helpers/publishLaneFixtures.ts';

/**
 * The single-record pflag StringSlice read: `gh` hands each flag value to Go's CSV reader before
 * appending its fields. This mirrors that read, including Go's CRLF-to-LF normalization, so the
 * test proves a quoted title is one field.
 */
function pflagStringSliceFields(value: string): string[] {
    const fields: string[] = [];
    let field = '';
    let quoted = false;
    for (let index = 0; index < value.length; index += 1) {
        const character = value.charAt(index);
        if (quoted) {
            if (character === '\r' && value.charAt(index + 1) === '\n') {
                // Go encoding/csv drops the CR of a CRLF pair even inside a quoted field.
                continue;
            }
            if (character === '"') {
                if (value.charAt(index + 1) === '"') {
                    field += '"';
                    index += 1;
                } else {
                    quoted = false;
                }
            } else {
                field += character;
            }
        } else if (character === '"' && field === '') {
            quoted = true;
        } else if (character === ',') {
            fields.push(field);
            field = '';
        } else {
            field += character;
        }
    }
    fields.push(field);
    return fields;
}

describe('lane publish', () => {
    describe('authoring model and tracker metadata', () => {
        it('makes no project calls without --project on a bound issue, including when the issue has project items', () => {
            const { port, calls } = fakePort({
                issueTracker: {
                    labels: [{ name: 'bug' }],
                    milestone: null,
                    projectItems: [{ title: 'Issue Board' }],
                },
                knownProjects: ['Issue Board'],
                currentMetadata: { labels: [] },
            });

            expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(
                calls.some(
                    (call) =>
                        call === 'projectList' || call.startsWith('prProjects:') || call.startsWith('projectEdit:')
                )
            ).toBe(false);
            expect(calls).toContain('metaEdit:88:glm-5.3,bug:-:-');
        });

        it('makes no project calls without --project on an issueless lane whose subject could have derived one', () => {
            const { port, calls } = fakePort({
                trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
                cwd: CLEANUP_LANE,
                subject: 'fix(ui): urgent regression',
                knownProjects: ['Sourdaw Bugs'],
                currentMetadata: { labels: [] },
            });

            expect(publishLane(undefined, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(
                calls.some(
                    (call) =>
                        call === 'projectList' || call.startsWith('prProjects:') || call.startsWith('projectEdit:')
                )
            ).toBe(false);
            expect(calls.some((call) => call.startsWith('metaEdit:'))).toBe(true);
        });

        it('resolves explicit --project titles case-insensitively and links only those titles', () => {
            const { port, calls } = fakePort({
                issueTracker: { labels: [{ name: 'bug' }], projectItems: [{ title: 'Issue Board' }] },
                knownProjects: ['Explicit Board', 'Sourdaw Roadmap', 'Issue Board'],
                currentMetadata: { labels: [modelLabelName('glm-5.3')], projectTitles: [] },
            });

            expect(
                publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    projects: ['explicit board', 'EXPLICIT BOARD', 'sourdaw roadmap'],
                })
            ).toBe(88);

            expect(calls).toContain('projectList');
            expect(calls.indexOf('projectList')).toBeLessThan(calls.indexOf('push:agent/12/work'));
            expect(calls).toContain('prProjects:88');
            expect(calls.filter((call) => call.startsWith('projectEdit:'))).toEqual([
                'projectEdit:88:Explicit Board,Sourdaw Roadmap',
            ]);
            expect(calls.join('\n')).not.toContain('Issue Board');
        });

        it('refuses an unknown --project title before any write', () => {
            const { port, calls } = fakePort({ knownProjects: ['Roadmap'], currentMetadata: { labels: [] } });

            expect(() =>
                publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    projects: ['Nope'],
                })
            ).toThrow(/--project "Nope" matches no project in gh project list/);

            expect(calls).toContain('projectList');
            expect(calls.some((call) => call.startsWith('push:') || call.startsWith('create:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('label:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('metaEdit:') || call.startsWith('projectEdit:'))).toBe(false);
        });

        it('fails an explicit --project before writes when the operator project listing is unavailable', () => {
            const { port, calls } = fakePort({ currentMetadata: { labels: [] } });
            port.knownProjectTitles = () => {
                calls.push('projectList');
                throw new Error('cannot read stored orchestrator authentication');
            };

            expect(() =>
                publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    projects: ['Roadmap'],
                })
            ).toThrow(
                /cannot list the owner's projects with the verified operator credential \(cannot read stored orchestrator authentication\); an explicit --project link requires that credential/
            );

            expect(calls).toContain('projectList');
            expect(calls.some((call) => call.startsWith('push:') || call.startsWith('create:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('label:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('metaEdit:') || call.startsWith('projectEdit:'))).toBe(false);
        });

        it('adds only missing project links and is a no-op when the pull request already carries them', () => {
            const partial = fakePort({
                knownProjects: ['Roadmap', 'Sourdaw Bugs'],
                currentMetadata: { labels: [modelLabelName('glm-5.3')], projectTitles: ['Roadmap'] },
            });
            expect(
                publishLane(12, partial.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    projects: ['roadmap', 'sourdaw bugs'],
                })
            ).toBe(88);
            expect(partial.calls).toContain('prProjects:88');
            expect(partial.calls.filter((call) => call.startsWith('projectEdit:'))).toEqual([
                'projectEdit:88:Sourdaw Bugs',
            ]);

            const complete = fakePort({
                knownProjects: ['Roadmap'],
                currentMetadata: { labels: [modelLabelName('glm-5.3')], projectTitles: ['Roadmap'] },
            });
            expect(
                publishLane(12, complete.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    projects: ['ROADMAP'],
                })
            ).toBe(88);
            expect(complete.calls).toContain('projectList');
            expect(complete.calls).toContain('prProjects:88');
            expect(complete.calls.some((call) => call.startsWith('metaEdit:') || call.startsWith('projectEdit:'))).toBe(
                false
            );
        });

        it('resolves a closed project title and skips an existing closed-project membership', () => {
            const title = 'Sourdaw Board (retired)';
            const existing = fakePort({
                knownProjects: [title],
                currentMetadata: { labels: [modelLabelName('glm-5.3')], projectTitles: [title] },
            });
            expect(
                publishLane(12, existing.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    projects: [title.toLowerCase()],
                })
            ).toBe(88);
            expect(existing.calls).toContain('projectList');
            expect(existing.calls).toContain('prProjects:88');
            expect(existing.calls.some((call) => call.startsWith('metaEdit:') || call.startsWith('projectEdit:'))).toBe(
                false
            );

            const missing = fakePort({
                knownProjects: [title],
                currentMetadata: { labels: [modelLabelName('glm-5.3')], projectTitles: [] },
            });
            expect(
                publishLane(12, missing.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    projects: [title.toLowerCase()],
                })
            ).toBe(88);
            expect(missing.calls.filter((call) => call.startsWith('projectEdit:'))).toEqual([
                'projectEdit:88:Sourdaw Board (retired)',
            ]);
        });

        it('CSV-quotes comma and quote project titles as one gh StringSlice field', () => {
            const commaTitle = 'Foo, Bar';
            const quoteTitle = 'The "Big" Board';
            const commaArgs = addPullRequestProjectsArgs(41, [commaTitle]);
            const quoteArgs = addPullRequestProjectsArgs(41, [quoteTitle]);
            const commaAt = commaArgs.indexOf('--add-project');
            const quoteAt = quoteArgs.indexOf('--add-project');
            expect(commaAt).toBeGreaterThanOrEqual(0);
            expect(quoteAt).toBeGreaterThanOrEqual(0);
            const commaField = commaArgs[commaAt + 1] ?? '';
            const quoteField = quoteArgs[quoteAt + 1] ?? '';
            expect(commaField).toBe('"Foo, Bar"');
            expect(quoteField).toBe('"The ""Big"" Board"');
            expect(pflagStringSliceFields(commaField)).toEqual([commaTitle]);
            expect(pflagStringSliceFields(quoteField)).toEqual([quoteTitle]);
            expect(commaArgs).not.toContain(commaTitle);
            expect(quoteArgs).not.toContain(quoteTitle);
            // The Go reader's quoted-CRLF normalization is why resolution refuses CR/LF titles.
            expect(pflagStringSliceFields('"A\r\nB"')).toEqual(['A\nB']);
        });

        it('refuses a resolved project title containing CRLF before any PR or metadata write', () => {
            const title = 'A\r\nB';
            const { port, calls } = fakePort({
                knownProjects: [title],
                currentMetadata: { labels: [] },
            });
            expect(() =>
                publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    projects: [title.toLowerCase()],
                })
            ).toThrow(/contains a CR or LF line break; refusing a title gh cannot round-trip/);
            expect(calls).toContain('projectList');
            expect(calls.some((call) => call.startsWith('push:') || call.startsWith('create:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('label:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('metaEdit:') || call.startsWith('projectEdit:'))).toBe(false);
        });

        it('never inherits issue membership or derives a project from the subject type', () => {
            const bound = fakePort({
                issueTracker: { projectItems: [{ title: 'Issue Board' }] },
                knownProjects: ['Issue Board', 'Sourdaw Bugs', 'Explicit Board'],
                currentMetadata: { labels: [modelLabelName('glm-5.3')], projectTitles: [] },
            });
            publishLane(12, bound.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                projects: ['Explicit Board'],
            });
            expect(bound.calls.filter((call) => call.startsWith('projectEdit:'))).toEqual([
                'projectEdit:88:Explicit Board',
            ]);
            expect(bound.calls.join('\n')).not.toContain('Issue Board');
            expect(bound.calls.join('\n')).not.toContain('Sourdaw Bugs');

            const issueless = fakePort({
                trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
                cwd: CLEANUP_LANE,
                subject: 'fix(ui): urgent regression',
                knownProjects: ['Sourdaw Bugs', 'Explicit Board'],
                currentMetadata: { labels: [modelLabelName('glm-5.3')], projectTitles: [] },
            });
            publishLane(undefined, issueless.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                projects: ['Explicit Board'],
            });
            expect(issueless.calls.filter((call) => call.startsWith('projectEdit:'))).toEqual([
                'projectEdit:88:Explicit Board',
            ]);
        });

        it('parses project rows and arguments and canonicalizes against the live listing', () => {
            expect(projectTitlesFromListing({ projects: [{ title: 'Roadmap' }, { title: 'Bugs' }] })).toEqual([
                'Roadmap',
                'Bugs',
            ]);
            expect(projectTitlesFromRow({ projectItems: [{ title: 'Roadmap' }, {}, { title: 'Roadmap' }] })).toEqual([
                'Roadmap',
            ]);
            expect(canonicalProjectTitle('ROADMAP', ['Roadmap'])).toBe('Roadmap');
            expect(() => canonicalProjectTitle('Nope', ['Roadmap'])).toThrow(
                /--project "Nope" matches no project in gh project list/
            );
            const projectList = projectListArgs('jcosta33');
            expect(projectList).toEqual([
                'project',
                'list',
                '--owner',
                'jcosta33',
                '--format',
                'json',
                '--limit',
                '1000',
                '--closed',
            ]);
            expect(Number(projectList[projectList.indexOf('--limit') + 1])).toBeGreaterThan(30);
            expect(pullRequestProjectItemsArgs(41)).toEqual([
                'pr',
                'view',
                '41',
                '--repo',
                'jcosta33/sourdaw',
                '--json',
                'projectItems',
            ]);
            expect(addPullRequestProjectsArgs(41, ['Sourdaw Bugs', 'Roadmap'])).toEqual([
                'pr',
                'edit',
                '41',
                '--repo',
                'jcosta33/sourdaw',
                '--add-project',
                'Sourdaw Bugs',
                '--add-project',
                'Roadmap',
            ]);
        });
    });
});
