import { CLAUSE_HEAD, MEMBER_JOIN, MODAL_NEGATION, OBJECT_MEMBER } from './constraintClauseWords';

const FULL_OBJECT_MEMBER = String.raw`${OBJECT_MEMBER}(?=${MEMBER_JOIN}|$)`;
const MAXIMAL_OBJECT_LIST = new RegExp(
    String.raw`${CLAUSE_HEAD}(?<object>${FULL_OBJECT_MEMBER}(?:${MEMBER_JOIN}${FULL_OBJECT_MEMBER})*)`,
    'dgiu'
);

function joinModalHoldMatch(
    masked: string,
    subjectMatch: RegExpExecArray,
    modalMatch: RegExpExecArray
): RegExpExecArray {
    const modalEnd = modalMatch.index + modalMatch[0].length;
    const subjectObject = subjectMatch.groups?.object;
    const subjectObjectIndices = subjectMatch.indices?.groups?.object;

    modalMatch[0] = masked.slice(subjectMatch.index, modalEnd);
    modalMatch.index = subjectMatch.index;
    modalMatch.groups = {
        ...modalMatch.groups,
        ...(subjectObject === undefined ? {} : { object: subjectObject }),
    };

    if (modalMatch.indices !== undefined) {
        modalMatch.indices[0] = [subjectMatch.index, modalEnd];
        modalMatch.indices.groups = {
            ...modalMatch.indices.groups,
            ...(subjectObjectIndices === undefined ? {} : { object: subjectObjectIndices }),
        };
    }

    return modalMatch;
}

/**
 * Matches subject-led modal negation clauses in linear time by finding each modal negation head first
 * and scanning only the prefix since the previous boundary for a maximal object list ending at it.
 */
export function createModalHoldMatcher(directionClause: string): (masked: string) => RegExpExecArray[] {
    const modalHoldHead = new RegExp(String.raw`(?<!\s)\s+${MODAL_NEGATION}\s+${directionClause}`, 'dgiu');

    return (masked: string): RegExpExecArray[] => {
        const matches: RegExpExecArray[] = [];
        let searchStart = 0;

        modalHoldHead.lastIndex = 0;
        MAXIMAL_OBJECT_LIST.lastIndex = 0;

        try {
            for (
                let modalMatch = modalHoldHead.exec(masked);
                modalMatch !== null;
                modalMatch = modalHoldHead.exec(masked)
            ) {
                const prefix = masked.slice(0, modalMatch.index);
                MAXIMAL_OBJECT_LIST.lastIndex = searchStart;

                let matched = false;
                for (
                    let subjectMatch = MAXIMAL_OBJECT_LIST.exec(prefix);
                    subjectMatch !== null;
                    subjectMatch = MAXIMAL_OBJECT_LIST.exec(prefix)
                ) {
                    if (subjectMatch.index + subjectMatch[0].length === modalMatch.index) {
                        const modalEnd = modalMatch.index + modalMatch[0].length;
                        matches.push(joinModalHoldMatch(masked, subjectMatch, modalMatch));
                        searchStart = modalEnd;
                        modalHoldHead.lastIndex = modalEnd;
                        matched = true;
                        break;
                    }
                }

                if (!matched) {
                    searchStart = modalMatch.index;
                }
            }
        } finally {
            modalHoldHead.lastIndex = 0;
            MAXIMAL_OBJECT_LIST.lastIndex = 0;
        }

        return matches;
    };
}
