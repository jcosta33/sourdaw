/**
 * A persistent native note store holds a bounded window in either playback mode.
 * Reserve half its entries for upcoming events, then keep as much spent trail
 * as fits. Dense parts therefore shorten the time window instead of losing
 * their tail. The clock must be sampled before that admitted horizon runs out;
 * this control-side writer cannot recover frames the engine already rendered.
 */
import { logger } from '#/infra/logger/appLogger';

import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { type LoopPassScope } from './delayedLoopPassPlacement';
import { isMidiNoteEvent } from './isMidiNoteEvent';
import {
    MIDI_NOTE_STORE_CAPACITY,
    MIDI_TRAIL_SECONDS,
    MIDI_WINDOW_SECONDS,
    type LiveMidiFrameGroup,
    type LiveMidiWriterPass,
    type LiveMidiWriterTarget,
    type MidiAdmission,
    type MidiWriterBatch,
} from './nativeLiveMidiWriterState';
import { secondsToFrames } from './secondsToFrames';

function firstGroupAtFrame(groups: readonly LiveMidiFrameGroup[], frame: number): number {
    let first = 0;
    let end = groups.length;
    while (first < end) {
        const middle = Math.floor((first + end) / 2);
        const group = groups[middle];
        if (!group) {
            throw new Error('a prepared MIDI frame index must have no gaps');
        }
        if (group.frame < frame) {
            first = middle + 1;
        } else {
            end = middle;
        }
    }
    return first;
}

/**
 * Which pass a stretch of the store is filled for: the one playing ahead of the
 * position, the next one after the seam, or the spent trail kept resident.
 */
type PassRange = 'current' | 'next' | 'trail';

/** Whether an event of one pass scope (`placeDelayedInLoopPass`) is held for that pass. */
function belongsIn(scope: LoopPassScope, range: PassRange, wrapsAfterEntry: number): boolean {
    if (scope === 'entry-pass') {
        // Spent once played: the engine would replay a resident entry on the next pass.
        return range === 'current' && wrapsAfterEntry === 0;
    }
    if (scope === 'post-entry-pass') {
        // Prefetched across seam 1 during pass 1, kept ahead on pass 2 so it sounds once,
        // then excluded from next and trail so clearExcluded clears it before pass 3.
        return (range === 'next' && wrapsAfterEntry === 0) || (range === 'current' && wrapsAfterEntry === 1);
    }
    if (scope === 'later-passes') {
        return range !== 'current' || wrapsAfterEntry >= 1;
    }
    return true;
}

/** How many wraps the engine has crossed since this pass's first reading. */
function wrapsAfterEntryPass(pass: LiveMidiWriterPass, loopWraps: number | null): number {
    const entryLoopWraps = pass.entryLoopWraps ?? null;
    if (loopWraps === null || entryLoopWraps === null || loopWraps <= entryLoopWraps) {
        return 0;
    }
    return loopWraps - entryLoopWraps;
}

type BelongsTo = (index: number) => boolean;

function membership(slot: LiveMidiWriterTarget, wrapsAfterEntry: number): (range: PassRange) => BelongsTo {
    return (range) => (index) => belongsIn(slot.loopPassScopes?.[index] ?? 'every-pass', range, wrapsAfterEntry);
}

function keepBelonging(indices: ReadonlySet<number>, belongs: BelongsTo): Set<number> {
    return new Set(Array.from(indices).filter((index) => belongs(index)));
}

type AheadWindow = Readonly<{
    position: number;
    start: number;
    end: number;
    firstAtPosition: number;
    horizonFrames: number;
    looping: boolean;
    /** Which events each range holds, by the passes they sound on. */
    belongsTo: (range: PassRange) => BelongsTo;
}>;

function takeAhead(
    slot: LiveMidiWriterTarget,
    groups: readonly LiveMidiFrameGroup[],
    window: AheadWindow,
    releases: ReadonlySet<number>
): Set<number> {
    const { belongsTo } = window;
    const selected = new Set(releases);
    const loopFirst = firstGroupAtFrame(groups, window.start);
    const loopEnd = firstGroupAtFrame(groups, window.end);
    function admit(group: LiveMidiFrameGroup, distance: number, belongs: BelongsTo): boolean {
        if (distance >= window.horizonFrames || selected.size - releases.size >= MIDI_NOTE_STORE_CAPACITY / 2) {
            return false;
        }
        const count = group.endEventIndex - group.firstEventIndex;
        if (count > MIDI_NOTE_STORE_CAPACITY) {
            if (!slot.saturationReported) {
                slot.saturationReported = true;
                logger.warn(
                    `[AudioEngine] plugin "${slot.deviceName}" on "${slot.trackName}" cannot schedule ` +
                        `${count} MIDI entries at the same frame; the engine store holds ${MIDI_NOTE_STORE_CAPACITY}`
                );
            }
            return false;
        }
        const additions = groupWithReleases(slot, group, selected, belongs);
        if (selected.size + additions.length > MIDI_NOTE_STORE_CAPACITY) {
            const required = groupWithReleases(slot, group, new Set(), belongs).length;
            if (required > MIDI_NOTE_STORE_CAPACITY && !slot.saturationReported) {
                slot.saturationReported = true;
                logger.warn(
                    `[AudioEngine] plugin "${slot.deviceName}" on "${slot.trackName}" cannot schedule ` +
                        `${required} MIDI entries including reserved releases for one frame group; ` +
                        `the engine store holds ${MIDI_NOTE_STORE_CAPACITY}`
                );
            }
            return false;
        }
        for (const index of additions) {
            selected.add(index);
        }
        return true;
    }
    for (let index = window.firstAtPosition; index < loopEnd; index += 1) {
        const group = groups[index];
        if (!group || !admit(group, group.frame - window.position, belongsTo('current'))) {
            return selected;
        }
    }
    // The native store replays this second range after the seam. Before the
    // region's first entry, the first range already includes its whole head.
    for (let index = loopFirst; window.looping && index < Math.min(window.firstAtPosition, loopEnd); index += 1) {
        const group = groups[index];
        if (!group || !admit(group, window.end - window.position + group.frame - window.start, belongsTo('next'))) {
            break;
        }
    }
    return selected;
}

/** Distant real offs reserve entries without admitting their future-frame neighbours. */
function groupWithReleases(
    slot: LiveMidiWriterTarget,
    group: LiveMidiFrameGroup,
    retained: ReadonlySet<number>,
    belongs: BelongsTo
): number[] {
    const additions = new Set<number>();
    for (let index = group.firstEventIndex; index < group.endEventIndex; index += 1) {
        if (!belongs(index)) {
            continue;
        }
        if (!retained.has(index)) {
            additions.add(index);
        }
        const event = slot.events[index];
        const partner = slot.loopNotePartners?.[index];
        if (event && isMidiNoteEvent(event) && event.isNoteOn && partner !== undefined && !retained.has(partner)) {
            additions.add(partner);
        }
    }
    return [...additions];
}

/** Visit only resident entries; all clears precede newly admitted frame groups. */
function clearExcluded(
    slot: LiveMidiWriterTarget,
    held: ReadonlySet<number>,
    retained: ReadonlySet<number>,
    sampleRate: number
): { commands: AudioGraphCommand[]; removed: Set<number> } {
    const commands: AudioGraphCommand[] = [];
    const removed = new Set<number>();
    let fromFrame: number | null = null;
    let lastFrame = 0;
    function flush(): void {
        if (fromFrame !== null) {
            commands.push({
                kind: 'clear-midi',
                target: slot.target,
                fromTime: fromFrame / sampleRate,
                toTime: (lastFrame + 1) / sampleRate,
            });
            fromFrame = null;
        }
    }
    const residents = Array.from(held).sort((left, right) => left - right);
    function frameOf(index: number | undefined): number {
        const event = index === undefined ? undefined : slot.events[index];
        if (!event) {
            throw new Error('a resident MIDI entry must belong to its pass programme');
        }
        return secondsToFrames(event.time, sampleRate);
    }
    for (let first = 0; first < residents.length;) {
        const frame = frameOf(residents[first]);
        let end = first + 1;
        while (end < residents.length && frameOf(residents[end]) === frame) {
            end += 1;
        }
        const members = residents.slice(first, end);
        if (members.every((member) => retained.has(member))) {
            flush();
        } else {
            // Clear addresses frames, so a reserved off sharing one with an
            // excluded resident must be rewritten in this same batch too.
            fromFrame ??= frame;
            lastFrame = frame;
            for (const member of members) {
                removed.add(member);
            }
        }
        first = end;
    }
    flush();
    return { commands, removed };
}

function spanningReleaseIndices(
    slot: LiveMidiWriterTarget,
    held: ReadonlySet<number>,
    opening: boolean,
    position: number,
    sampleRate: number
): Set<number> {
    const releases = new Set<number>();
    if (opening) {
        for (const index of slot.loopOpeningNoteOffIndices ?? []) {
            const event = slot.events[index];
            if (event !== undefined && secondsToFrames(event.time, sampleRate) >= position) {
                releases.add(index);
            }
        }
    }
    for (const index of held) {
        if (noteOffSpansPosition(slot, index, position, sampleRate)) {
            releases.add(index);
        }
    }
    return releases;
}

function noteOffSpansPosition(
    slot: LiveMidiWriterTarget,
    index: number,
    position: number,
    sampleRate: number
): boolean {
    const event = slot.events[index];
    const partner = slot.loopNotePartners?.[index];
    const onset = partner === undefined ? undefined : slot.events[partner];
    if (!event || !isMidiNoteEvent(event) || event.isNoteOn || !onset) {
        return false;
    }
    return secondsToFrames(onset.time, sampleRate) < position && secondsToFrames(event.time, sampleRate) >= position;
}

function retainTrail(
    slot: LiveMidiWriterTarget,
    groups: readonly LiveMidiFrameGroup[],
    firstAtPosition: number,
    retained: Set<number>,
    trailFloorFrame: number,
    sampleRate: number,
    clearedBefore: number,
    belongs: BelongsTo
): number {
    for (let groupIndex = firstAtPosition - 1; groupIndex >= 0; groupIndex -= 1) {
        const group = groups[groupIndex];
        if (!group || group.frame < trailFloorFrame) {
            break;
        }
        if (retained.has(group.firstEventIndex)) {
            continue;
        }
        const additions = groupWithReleases(slot, group, retained, belongs);
        if (retained.size + additions.length > MIDI_NOTE_STORE_CAPACITY) {
            break;
        }
        for (const index of additions) {
            retained.add(index);
        }
        clearedBefore = Math.min(clearedBefore, group.frame / sampleRate);
    }
    return clearedBefore;
}

export function loopMidiWindowBatch(
    pass: LiveMidiWriterPass,
    positionSeconds: number,
    loopWraps: number | null,
    opening = false
): MidiWriterBatch {
    const region = pass.loopRegion;
    const position = secondsToFrames(positionSeconds, pass.sampleRate);
    const start = secondsToFrames(region?.startSeconds ?? 0, pass.sampleRate);
    const end = region ? secondsToFrames(region.endSeconds, pass.sampleRate) : Infinity;
    const wrapped = pass.looping && loopWraps !== pass.lastLoopWraps;
    // A wrap can be missed between polls even when the next position is larger.
    const floor = wrapped ? (region?.startSeconds ?? 0) : pass.lastClearedBeforeSeconds;
    const trailFloorFrame = Math.max(
        secondsToFrames(floor, pass.sampleRate),
        position - secondsToFrames(MIDI_TRAIL_SECONDS, pass.sampleRate)
    );
    const wrapsAfterEntry = wrapsAfterEntryPass(pass, loopWraps);
    let clearedBefore = positionSeconds;
    const commands: AudioGraphCommand[] = [];
    const admissions: MidiAdmission[] = [];
    for (const slot of pass.targets) {
        const groups = slot.loopFrameGroups;
        if (!groups) {
            throw new Error('a MIDI target must be indexed by its arm');
        }
        const firstAtPosition = firstGroupAtFrame(groups, position);
        const held = new Set(opening ? [] : slot.heldEventIndices);
        const belongsTo = membership(slot, wrapsAfterEntry);
        const releases = keepBelonging(
            spanningReleaseIndices(slot, held, opening, position, pass.sampleRate),
            belongsTo('current')
        );
        const ahead = takeAhead(
            slot,
            groups,
            {
                position,
                start,
                end,
                firstAtPosition,
                horizonFrames: MIDI_WINDOW_SECONDS * pass.sampleRate,
                looping: pass.looping,
                belongsTo,
            },
            releases
        );
        const retained = new Set(ahead);
        clearedBefore = retainTrail(
            slot,
            groups,
            firstAtPosition,
            retained,
            trailFloorFrame,
            pass.sampleRate,
            clearedBefore,
            belongsTo('trail')
        );
        const cleared = clearExcluded(slot, held, retained, pass.sampleRate);
        const heldAfter = new Set(
            Array.from(held).filter((index) => retained.has(index) && !cleared.removed.has(index))
        );
        const wanted = new Set(ahead);
        for (const index of cleared.removed) {
            if (retained.has(index)) {
                wanted.add(index);
            }
        }
        const added = Array.from(wanted)
            .filter((index) => !heldAfter.has(index))
            .sort((left, right) => left - right);
        if (opening) {
            commands.push({ kind: 'clear-midi', target: slot.target, fromTime: 0, toTime: null });
        } else {
            commands.push(...cleared.commands);
        }
        if (added.length > 0) {
            commands.push({
                kind: 'schedule-midi',
                target: slot.target,
                probabilitySeed: pass.probabilitySeed,
                notes: added.map((index) => slot.events[index]).filter((event) => event !== undefined),
            });
        }
        for (const index of added) {
            heldAfter.add(index);
        }
        admissions.push({
            slot,
            admitted: added.length,
            heldAfter: heldAfter.size,
            heldEventIndicesAfter: [...heldAfter],
        });
    }
    return {
        commands,
        admissions,
        lastClearedBeforeSeconds: Math.max(region?.startSeconds ?? 0, clearedBefore),
        loopWraps,
    };
}
