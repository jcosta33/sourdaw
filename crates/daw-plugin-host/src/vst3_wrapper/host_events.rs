//! COM event-list ABI wrappers and host/plugin event translation.

use super::*;

/// The `inputEvents` list one block hands the plugin.
pub(super) struct HostEventList {
    events: Cell<[Event; MAX_MIDI_EVENTS_PER_BLOCK]>,
    count: Cell<usize>,
}

impl HostEventList {
    pub(super) fn new() -> Self {
        Self {
            events: Cell::new([empty_event(); MAX_MIDI_EVENTS_PER_BLOCK]),
            count: Cell::new(0),
        }
    }

    pub(super) fn reset(&self) {
        self.count.set(0);
    }

    /// Append one note event. RT-safe.
    ///
    /// The list holds [`MAX_MIDI_EVENTS_PER_BLOCK`], the most the seam hands
    /// over in one call, so the bound never cuts a caller's events: it only
    /// stops a caller breaking that contract from writing past the array.
    pub(super) fn push(&self, event: Event) {
        let count = self.count.get();
        if count == MAX_MIDI_EVENTS_PER_BLOCK {
            return;
        }
        // SAFETY: `Cell::as_ptr` yields the live array; nothing else aliases it,
        // because only the audio thread touches this list and only between
        // `reset` and the `process` call that reads it.
        unsafe {
            (*self.events.as_ptr())[count] = event;
        }
        self.count.set(count + 1);
    }

    pub(super) fn is_empty(&self) -> bool {
        self.count.get() == 0
    }
}

impl Class for HostEventList {
    type Interfaces = (IEventList,);
}

impl IEventListTrait for HostEventList {
    unsafe fn getEventCount(&self) -> int32 {
        self.count.get() as int32
    }

    unsafe fn getEvent(&self, index: int32, e: *mut Event) -> int32 {
        if index < 0 || index as usize >= self.count.get() || e.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `Cell::as_ptr` yields the live array and `index` is below the
        // pushed count; nothing writes the list during the `process` reading it.
        let event = unsafe { (*self.events.as_ptr())[index as usize] };
        // SAFETY: non-null (checked above); `getEvent`'s `e` is the plugin's own
        // writable out-parameter, live for this call.
        unsafe { *e = event };
        kResultOk
    }

    unsafe fn addEvent(&self, _e: *mut Event) -> int32 {
        // Output events are absorbed: the seam has nowhere to route a plugin's
        // generated MIDI yet, and accepting it silently would claim otherwise.
        kInvalidArgument
    }
}

/// The `outputEvents` list one block hands the plugin.
///
/// Write-only from the plugin's side. The notes it adds are held here, in
/// storage preallocated at construction, until the processor answers: a call it
/// refuses produced no output the host stands behind, so its notes are
/// discarded, and only a successful call's are handed to the instance's
/// wait-free [`OutputNoteQueue`], together with the count of notes staging had
/// no room for. Nothing here allocates.
pub(super) struct HostOutputEventList {
    staged: Box<[Cell<HostMidiEvent>]>,
    staged_count: Cell<usize>,
    overflowed: Cell<u32>,
    /// Frames in the current call's block; an idle flush has none.
    block_frames: Cell<usize>,
}

impl HostOutputEventList {
    pub(super) fn new() -> Self {
        Self {
            staged: (0..OUTPUT_NOTE_CAPACITY)
                .map(|_| Cell::new(HostMidiEvent::default()))
                .collect(),
            staged_count: Cell::new(0),
            overflowed: Cell::new(0),
            block_frames: Cell::new(0),
        }
    }

    /// Start a call over a block of `frames`, dropping whatever an earlier
    /// call left uncommitted. **RT-safe.**
    pub(super) fn begin(&self, frames: usize) {
        self.staged_count.set(0);
        self.overflowed.set(0);
        self.block_frames.set(frames);
    }

    /// Hand this call's notes to the queue, in the order the plugin wrote
    /// them, and count the ones staging could not hold. **RT-safe.** A note
    /// the queue has no room for is counted there.
    pub(super) fn commit(&self, producer: &mut OutputNoteProducer) {
        for note in &self.staged[..self.staged_count.get()] {
            producer.push(note.get());
        }
        producer.count_dropped(self.overflowed.get());
        self.begin(0);
    }
}

impl Class for HostOutputEventList {
    type Interfaces = (IEventList,);
}

impl IEventListTrait for HostOutputEventList {
    unsafe fn getEventCount(&self) -> int32 {
        0
    }

    unsafe fn getEvent(&self, _index: int32, _e: *mut Event) -> int32 {
        kInvalidArgument
    }

    /// Capture a note the plugin produced. Any other event type is accepted
    /// and not kept: the seam carries notes, and refusing the rest would tell
    /// the plugin its output failed. A malformed note is refused and not
    /// kept. A note staging has no room for is refused, and counted as dropped
    /// if the call succeeds.
    unsafe fn addEvent(&self, e: *mut Event) -> int32 {
        if e.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: non-null (checked above); `addEvent`'s `e` points at the
        // plugin's event, live for this call.
        let event = unsafe { &*e };
        let note = match output_event(event, self.block_frames.get()) {
            OutputEvent::Note(note) => note,
            OutputEvent::Malformed => return kInvalidArgument,
            OutputEvent::Other => return kResultOk,
        };
        let count = self.staged_count.get();
        let Some(slot) = self.staged.get(count) else {
            self.overflowed.set(self.overflowed.get().saturating_add(1));
            return kResultFalse;
        };
        slot.set(note);
        self.staged_count.set(count + 1);
        kResultOk
    }
}

/// The channels a MIDI note can be on.
const NOTE_CHANNELS: std::ops::RangeInclusive<i16> = 0..=15;

/// What one output event is to the note capture.
enum OutputEvent {
    Note(HostMidiEvent),
    /// A note the host cannot stand behind: its pitch is not a MIDI note, its
    /// channel is not a MIDI channel, its velocity is not finite, or its offset
    /// lies outside the call's block.
    Malformed,
    /// Any event type other than a note.
    Other,
}

/// Read one output event of a call over a block of `block_frames`.
///
/// An idle flush has no frames, so its only valid offset is 0.
fn output_event(event: &Event, block_frames: usize) -> OutputEvent {
    let (pitch, velocity, channel, is_note_on) = if event.r#type == EventTypes_::kNoteOnEvent as u16
    {
        // SAFETY: the type tag names the `noteOn` arm of the payload union.
        let on = unsafe { event.__field0.noteOn };
        (on.pitch, on.velocity, on.channel, true)
    } else if event.r#type == EventTypes_::kNoteOffEvent as u16 {
        // SAFETY: the type tag names the `noteOff` arm of the payload union.
        let off = unsafe { event.__field0.noteOff };
        (off.pitch, off.velocity, off.channel, false)
    } else {
        return OutputEvent::Other;
    };
    let Some(note) = u8::try_from(pitch).ok().filter(|note| *note <= 127) else {
        return OutputEvent::Malformed;
    };
    let Some(frame_offset) = offset_within(event.sampleOffset, block_frames) else {
        return OutputEvent::Malformed;
    };
    if !NOTE_CHANNELS.contains(&channel) || !velocity.is_finite() {
        return OutputEvent::Malformed;
    }
    OutputEvent::Note(HostMidiEvent {
        note,
        velocity: midi_velocity(velocity, is_note_on),
        channel,
        is_note_on,
        frame_offset,
        message: HostMidiMessage::Note,
    })
}

/// `offset` as a frame of a block of `block_frames`, or `None` when it falls
/// outside it. A block of no frames admits offset 0 alone.
fn offset_within(offset: int32, block_frames: usize) -> Option<u32> {
    let frame = u32::try_from(offset).ok()?;
    (usize::try_from(frame).ok()? < block_frames.max(1)).then_some(frame)
}

/// A normalised VST3 velocity as a MIDI velocity, the inverse of
/// [`note_event`]'s `velocity / 127`.
///
/// A note-on keeps a velocity of at least 1: MIDI reads a velocity-0 note-on
/// as a release, so a quiet note-on must not round to one.
fn midi_velocity(velocity: f32, is_note_on: bool) -> u8 {
    let midi = (velocity.clamp(0.0, 1.0) * 127.0).round() as u8;
    if is_note_on {
        midi.max(1)
    } else {
        midi
    }
}

fn empty_event() -> Event {
    // SAFETY: `Event` is a plain `repr(C)` POD whose payload is a union; zero is
    // a valid bit pattern for every arm.
    unsafe { std::mem::zeroed() }
}

/// Build the VST3 event for one host note.
///
/// `sampleOffset` carries the event's `frame_offset`, which is what sounds a
/// note on the sample it was written on rather than at the head of whichever
/// block carried it.
pub(super) fn note_event(source: HostMidiEvent) -> Event {
    let mut event = empty_event();
    event.busIndex = 0;
    event.sampleOffset = source.frame_offset as i32;
    event.ppqPosition = 0.0;
    event.flags = 0;
    let normalised_velocity = f32::from(source.velocity) / 127.0;
    if source.is_note_on {
        event.r#type = EventTypes_::kNoteOnEvent as u16;
        event.__field0 = Event__type0 {
            noteOn: NoteOnEvent {
                channel: source.channel,
                pitch: i16::from(source.note),
                tuning: 0.0,
                velocity: normalised_velocity,
                length: 0,
                noteId: -1,
            },
        };
        return event;
    }
    event.r#type = EventTypes_::kNoteOffEvent as u16;
    event.__field0 = Event__type0 {
        noteOff: NoteOffEvent {
            channel: source.channel,
            pitch: i16::from(source.note),
            velocity: normalised_velocity,
            noteId: -1,
            tuning: 0.0,
        },
    };
    event
}
