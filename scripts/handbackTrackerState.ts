import { readSettledTimeline, type Gh } from './claimTrackerIssue.ts';
import { ORCHESTRATOR_USER_NODE_ID, REQUIRED_REPOSITORY, parseGraphqlResponse } from './githubAppIdentity.ts';
import { fail } from './prContract.ts';
import {
    HAND_BACK_STATUS,
    type HandbackEvent,
    type HandbackRequest,
    type HandbackState,
} from './trackerIssueHandback.ts';

const QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){state labels(first:100){totalCount nodes{name}} projectItems(first:100){totalCount nodes{id isArchived fieldValueByName(name:"Status"){... on ProjectV2ItemFieldSingleSelectValue{name}} project{id fields(first:100){totalCount nodes{... on ProjectV2SingleSelectField{id name options{id name}}}}}}}}}}`;

type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return fail('handback state returned malformed data');
    }
    return value as RecordValue;
}
function string(value: unknown): string {
    if (typeof value !== 'string' || value.length === 0) {
        return fail('handback state returned malformed data');
    }
    return value;
}
function nodes(value: unknown): RecordValue[] {
    const connection = object(value);
    if (
        !Array.isArray(connection.nodes) ||
        !Number.isSafeInteger(connection.totalCount) ||
        connection.totalCount !== connection.nodes.length
    ) {
        return fail('handback state connection is incomplete');
    }
    return connection.nodes.map(object);
}
function eventId(value: unknown): string {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
        return fail('handback timeline has invalid event ID');
    }
    return String(value);
}

export type HandbackBoardOption = {
    itemId: string;
    projectId: string;
    fieldId: string;
    optionId: string;
    destination: string;
};

function planBoards(projectItems: unknown, request: HandbackRequest) {
    const boardOptions: HandbackBoardOption[] = [];
    const boards = nodes(projectItems).map((item) => {
        const project = object(item.project);
        const fields = nodes(project.fields).filter((field) => field.name === 'Status');
        if (fields.length !== 1 || !fields[0]) {
            return fail('handback board has ambiguous Status field');
        }
        const field = fields[0];
        const fieldId = string(field.id);
        if (!Array.isArray(field.options)) {
            return fail('handback board Status options malformed');
        }
        const options = field.options.map(object);
        const destination = HAND_BACK_STATUS[request.disposition].board;
        let optionId = '';
        for (const required of ['In progress', destination]) {
            const matches = options.filter((option) => option.name === required);
            if (matches.length !== 1 || !matches[0]) {
                return fail(`handback board lacks an unambiguous ${required} option`);
            }
            const id = string(matches[0].id);
            if (required === destination) {
                optionId = id;
            }
        }
        if (typeof item.isArchived !== 'boolean') {
            return fail('handback board archive state malformed');
        }
        const itemId = string(item.id);
        const projectId = string(project.id);
        boardOptions.push({ itemId, projectId, fieldId, optionId, destination });
        return {
            itemId,
            projectId,
            archived: item.isArchived,
            status: string(object(item.fieldValueByName).name),
        };
    });
    return { boards, boardOptions };
}

type TimelineEntry = ReturnType<typeof readSettledTimeline>[number];

function uniqueEventId(id: string, seen: Set<string>): string {
    if (seen.has(id)) {
        return fail('handback timeline has duplicate event ID');
    }
    seen.add(id);
    return id;
}

function projectClaim(entry: TimelineEntry, seen: Set<string>): HandbackEvent | undefined {
    const user = object(entry.user);
    if (user.node_id !== ORCHESTRATOR_USER_NODE_ID || typeof entry.body !== 'string') {
        return undefined;
    }
    const match = /^Claimed by pnpm issue:claim \(sourdaw-claim:v1:([0-9a-f-]{36})\)\.$/.exec(entry.body);
    if (!match?.[1]) {
        return undefined;
    }
    const createdAt = string(entry.created_at);
    if (entry.updated_at !== createdAt || !Number.isFinite(Date.parse(createdAt))) {
        return fail('handback claim was edited or has invalid time');
    }
    return { id: uniqueEventId(`comment:${eventId(entry.id)}`, seen), kind: 'claim', token: match[1], createdAt };
}

function projectLifecycle(entry: TimelineEntry, seen: Set<string>): HandbackEvent | undefined {
    const kind = entry.event;
    if (kind !== 'labeled' && kind !== 'unlabeled' && kind !== 'closed' && kind !== 'reopened') {
        return undefined;
    }
    const label = kind === 'labeled' || kind === 'unlabeled' ? string(object(entry.label).name) : undefined;
    if (label !== undefined && !label.startsWith('status:')) {
        return undefined;
    }
    const id = uniqueEventId(`event:${eventId(entry.id)}`, seen);
    const actor = string(object(entry.actor).node_id);
    if (kind === 'labeled' || kind === 'unlabeled') {
        if (label === undefined) {
            return fail('handback label missing');
        }
        return { id, kind, actor, label };
    }
    return { id, kind, actor };
}

function projectTimeline(timeline: ReturnType<typeof readSettledTimeline>): HandbackEvent[] {
    const seen = new Set<string>();
    const events: HandbackEvent[] = [];
    for (const entry of timeline) {
        const event = entry.event === 'commented' ? projectClaim(entry, seen) : projectLifecycle(entry, seen);
        if (event === undefined) {
            continue;
        }
        events.push(event);
    }
    return events;
}

/** Read a complete issue snapshot and preflight each board's destination option. */
export function readHandbackState(
    request: HandbackRequest,
    gh: Gh,
    onOptions?: (options: HandbackBoardOption[]) => void
): HandbackState {
    const [owner, name] = REQUIRED_REPOSITORY.split('/');
    if (!owner || !name) {
        return fail('invalid repository');
    }
    const response = object(
        parseGraphqlResponse(
            gh([
                'api',
                'graphql',
                '-f',
                `query=${QUERY}`,
                '-f',
                `owner=${owner}`,
                '-f',
                `name=${name}`,
                '-F',
                `number=${request.issue}`,
            ]),
            'handback state'
        )
    );
    const issue = object(object(object(response.data).repository).issue);
    if (issue.state !== 'OPEN' && issue.state !== 'CLOSED') {
        return fail('handback issue state malformed');
    }
    const labelNames = nodes(issue.labels).map((label) => string(label.name));
    const statusLabels = labelNames.filter((label) => label.startsWith('status:')).sort();
    const { boards, boardOptions } = planBoards(issue.projectItems, request);
    const events = projectTimeline(readSettledTimeline(request.issue, gh));
    onOptions?.(boardOptions);
    return { open: issue.state === 'OPEN', statusLabels, events, boards };
}
