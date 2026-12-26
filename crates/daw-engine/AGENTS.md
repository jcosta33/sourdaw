# crates/daw-engine — Agent Guidelines

Real-time audio processing graph, CPAL/WASAPI device drivers, audio thread priority management, and lock-free host communication.

## Domain Ownership

- Owns OS audio device streams (CPAL / Windows IAudioClient3/WASAPI; ADR 0027), audio callback loops, and real-time graph dispatch.
- Owns lock-free SPSC communication rings (`rtrb`, `triple_buffer`) between control and audio threads.
- Does not own plugin binary discovery or scanning (`daw-plugin-host`), file decoding (`daw-io`), or frontend WebAudio graphs (`src/modules/AudioEngine`).

## Real-Time Invariants (Hard)

- **Zero Allocation & Zero Locks**: Audio render callbacks (`audio_thread.rs`) must execute with zero heap allocations, zero mutex locks, and zero blocking syscalls (`assert_no_alloc` in debug tests).
- **Headroom over Latency**: SPSC ring buffers must decouple the audio callback from asynchronous command processing, so control-thread work never blocks the callback and no queued command is silently dropped.
- **One clock**: every plugin the engine hosts runs inline on the audio callback, inside the chain that holds it. A hosted instance is registered homed detached — releasing it from a chain returns it to a placement that runs nowhere — and nothing renders it on a second cadence.
- **Teardown Order**: Audio streams must stop and drain before dropping downstream DSP nodes or CLAP plugin instances.
- **A note reaches its instrument on the sample it was written for**: a scheduled note reaches the
  instrument on the sample that renders its timeline frame, in the block that renders it; an
  immediate note reaches it at the head of the next block, because a note played live has no
  timeline position to stamp it against; and a note behind the playhead when it is scheduled is
  stored and counted late, never fired out of order. Quantising a scheduled note to a block boundary
  puts it up to a buffer away from where it was written, and firing a late one at the head of the
  next block puts it ahead of everything already sounding — both are audible, and neither is a
  timing a DAW is allowed to invent.
- **Events reach a plugin in non-decreasing time**: every event a device is handed in one call is
  stamped no earlier than the one before it, because that is what CLAP requires of a host and what a
  VST3 processor reads its sample offsets as. That order is a property of the block a device is
  handed, so it is the block's own frame of reference the stamps are measured in: a chain device is
  handed one span at a time and its stamps run from the span's first frame, while a master insert
  drains once per callback over the whole buffer and its stamps run from the callback's. Notes
  scheduled for one frame reach the instrument in the order their producers stored them, which is
  the only order a producer can express for a pair that sounds on one sample.
- **Automation reaches a hosted plugin on the sample it was written for**: a hosted parameter stamp
  is handed to the plugin at the offset of its frame inside the span that renders it, measured in
  that same frame of reference, and several stamps for one parameter in one span all arrive, in
  stamp order — the points of one ramp, not newer values replacing older ones. A stamp the
  playhead has passed, and a write with no timeline position (an edit from the UI), land at the
  head of the block. Parameter values and notes share the plugin's one time-ordered event list,
  and at one sample a parameter value comes first, so a note sounds with the value written for
  its own sample. Splitting the process call at each point instead would change the block sizes a
  plugin sees, which is what both formats' per-event offsets exist to avoid.
- **A timeline clip sounds on the loop passes it names**: a clip carries a pass scope — every pass
  (the default), the entry pass only, or every pass after a wrap — and the engine renders it only on
  the passes that scope names. The pass is the scheduler's: a loop wrap begins an after-wrap pass on
  the seam sample, and a play start, a stop, a locate and a loop region that differs from the one
  installed (moved, resized, toggled, or moved in frames by a tempo or meter change) begin a new
  entry pass; a play or region restated unchanged and a clip re-send keep the pass in force. The
  scheduler tests table every such event, one test each. The check is a
  field compare in the render, so it allocates and locks nothing. The scope exists so a producer can
  place material a delay carries across the seam (`src/modules/AudioEngine` states that law); the
  engine itself never moves a clip. `clear-clips` removes every clip a strip holds in the same batch
  as the clips that replace it, so no block renders a strip half replaced.
- A prepared shortening of the same authored beat loop preserves the old beat when a rolling cursor
  was inside the old loop but reaches the new end. Reproject the matching clip programme in the
  same fence; do not synthesize a wrap or seek. Test a real wrap and PCM after the transition, plus
  deliberate locates and genuinely moved regions, which keep their existing frame behavior.
- **A stop, a locate, a loop wrap, and a clear release every note the store has sounded**: each of
  them leaves the frame a sounding note's note-off was written for behind — the playhead stands
  still, moves away from it, turns back before reaching it, or the clear takes that frame out of the
  arrangement altogether — so nothing is going to render that note-off, and the instrument would
  hold the key until something unrelated happened to release it. The release is a note-off at the
  head of whatever renders next, on the seam for a loop wrap. A note played live is not released: it
  has no timeline position and no scheduled note-off, so a key the player is holding stays held
  exactly as it does on hardware.
- **A clear releases once the drain has settled, and only against what the store then holds**: a
  producer rewrites a bar by clearing it and scheduling the replacement in one drain, so a note-off
  a clear strips is as often a release being moved as one being deleted, and a release taken at the
  clear cuts short a note the rewrite only meant to lengthen. A clear therefore records the sounding
  notes whose note-off it removed and answers them once the whole drain has applied: a note the
  settled store holds a note-off for on the playhead or past it, ahead of any note-on of that same
  key, is released by that note-off, and one with none is owed the release at the head of whatever
  renders next. A note-off standing past a later note-on is the release of that later note, so it
  covers nothing and reading it as cover would hold the deleted note down until the arrangement
  pressed the key again. A note-on a clear removes owes nothing either way; either it never sounded,
  or it did and its own note-off is still where the producer wrote it. The sounding set holds one
  bit per (channel, note), so the model admits at most one sounding note per key at a time, and the
  first-entry-decides rule above is sound by that construction alone; a producer that overlaps two
  notes on one key is answered with one release for both.
- **A stop, a locate and a loop wrap lift the pedals the store pressed, never the player's**: a
  sustain, sostenuto or soft pedal a scheduled channel message pressed is arrangement material, so
  a stop, a locate or a loop wrap owes it a lift (value 0) after the stored notes' releases, exactly
  as it owes a stored note its note-off; a lift the event buffer refuses stays owed. A lift of the
  pedal, or a Reset All Controllers on its channel, that the instrument receives answers a stored
  press whoever sent it (the player, an owed payment, stored playback or an edge), so the edge owes
  that press nothing; a live lift, or its payment, that a discard takes before it arrives answers
  nothing. Each edge leaves
  behind the frame the pedal's written lift was for, so without it a pedal pressed late in a loop,
  with its lift past the loop end, would stay down through a pass where the arrangement has it up.
  The wrap pays on the seam, as its note-offs are paid; a pass that presses the pedal again
  presses it after the lift. A pedal played live is the player's foot and no trigger moves it:
  the live channel messages a device is handed are noted per channel and pedal, and a lift an edge
  owes for a stored press on a channel the player holds is settled without reaching the
  instrument, while the player's own lift still passes through. The note follows delivery, not the
  queue: a live press the device refused, a bypass discarded unread, or a full buffer shed never
  reached the instrument and is no foot of the player's, while a pedal the instrument already took
  stays the player's through a bypass. An edge's lift is decided where the edge sits in the block:
  a lift queued ahead of it answers it, and the player's press still queued ahead of it spares it
  once that press arrives. Each debt stays owed until the lift that answers it reaches the
  instrument, so a discard leaves it owed, and a stored press queued after the edge (the next
  pass's) is never lifted by it. The player's lift, and Reset All Controllers (which
  lifts the channel's pedals on the instrument) or All Notes Off (which leaves a pedal down but
  ends the player's claim for the transport's edges) on the channel, clear the note. Nothing else
  does on its own: input that stops reaching a device (a target switch, a sink move, an unplug or
  input reset, a teardown, a native Stop that parks the session, where a lift sent while parked is
  dropped, or MIDI Learn or a mapping taking the controller) moves nothing, and until the player's
  holds are released the engine keeps treating the pedal as the player's foot, so the edge lifts
  for stored presses on that channel stay settled. A release of the player's live holds, on a
  channel mask, for chosen pedals and the wheel, is answered by the engine from its own record. A
  pedal the player claims, or has down on the instrument, is lifted as the player's own lift would
  be (owed if the device refuses or a discard takes it, paid at the device's next block), unless
  stored playback still holds it: then only the claim ends, and the stored lift or the next edge
  raises it, because a lift sent now would raise a pedal the arrangement has down. With no stored
  press holding the pedal, the instrument's pedal can only be down from the player's own press, so
  a delivered All Notes Off, which ends the claim and leaves the pedal down, does not stop the
  release from lifting it. The wheel is recentred where the player left it off centre, by the
  latest position known (queued, else owed, else the wheel claim): the claim is set by a live
  off-centre bend the instrument receives and ended by a live centre, Reset All Controllers or a
  stored bend after it, and an owed bend is replaced by the centred one. A live press or bend sent
  after a release supersedes it in drain order. The release carries no device address, because live
  input reaches exactly one target at a time and every device's live claims are that input's.
  Apart from that claim, the engine follows
  each pedal the instrument has down through every pedal event it receives, in order, live or
  stored: a press holds it, and only a lift or Reset All Controllers the instrument receives (the
  player's, stored playback's, an owed one or an edge's) lets it go, so All Notes Off ends the
  claim but not that. A player's lift (by the engaged reading) or Reset All Controllers that the device refuses
  at the door, bypassed, placed nowhere, or behind a buffer full of held events, still ends the
  claim on its pedal and channel (every pedal of the channel for Reset All Controllers), and owes
  a lift (value 0) for each pedal it covered that the instrument has down, however it went down
  (a stored press an edge spared under the player's foot included), and for a live press still
  queued. A refused live bend is owed as the channel's latest
  refused position, and a refused Reset All Controllers also owes a centred bend (8192, MIDI
  RP-015). A queue a bypass or a removal discards before the device reads it owes what it
  swallowed the same way: a live lift or Reset All Controllers in it ends the claim and owes a
  lift for each pedal it covered that the instrument has down, and the latest bend in it (a
  centred one for Reset All Controllers) is owed, unless a bend refused after it is owed
  already; a press in it still claims nothing. A live bend the device took and a full buffer then
  shed, with no bend on its channel reaching the instrument in that block, is owed the same way;
  a Reset All Controllers the instrument receives centres the wheel, so it counts as the channel's
  bend unless a bend was queued after it on that channel: it is never shed, so it can arrive older
  than a bend the buffer shed, and the player's last position is the one owed.
  Owed lifts, then owed bends, are queued at the head of the first block the device is next
  handed, ahead of anything else queued for it, and each stays owed until the instrument receives
  it: one the buffer refuses, a bypass discards or a full buffer sheds is queued again at the next
  block. A live press of the pedal that the instrument receives settles its owed lift, because the
  pedal is down again under the player's foot and their own lift will lift it. A refused All Notes
  Off changes nothing, because it would not have lifted the pedal and the player's foot may still
  be down. A live controller or channel pressure that the device refuses, a discard takes
  unread, or a full buffer sheds is owed as its latest value per channel and controller (per
  channel for pressure): it is paid at the head of the first block the device is next handed,
  after the lifts and the bends, stays owed until a value of that setting reaches the instrument,
  and a newer live value of the setting supersedes it. A Reset All Controllers on the channel,
  queued, delivered, refused or discarded, drops the owed controller and pressure values that
  preceded it, because the instrument resets them (MIDI RP-015) and a value paid after the reset
  would undo it; a value sent after the reset is owed as usual. Never owed as a latest value: the pedals
  (64, 66, 67), which have the lift ledger that owes a lift rather than a value; the channel mode
  messages (120 to 127), which are events, with Reset All Controllers owed by its own ledger; and
  the registered and non-registered parameter family with Data Entry (6, 38, 96 to 101), which
  are messages to a state machine, where a latest value replayed out of order with its selecting
  messages could select or write the wrong parameter. No edge itself moves the player's
  other controls either: a bend, pressure or controller played live stays where the player left
  it through a stop, a locate and a wrap. A chase that follows an edge applies stored state, and
  a held wheel or controller takes the chased stored value just as stored playback would set it.
  Built-in bodies voice keys alone and pass every channel message by.
- **A chase is stored material, banked and flushed behind the drain's debts**: a play start, a
  locate and a loop wrap land the playhead where controllers, pedals and a bend are already in
  force, and the control side states that state as `ChaseMidi` commands (the native decode refuses a
  chase carrying a channel mode message, controllers 120 to 127, by name). The drain only banks
  each on its device (128 per device, a full bank refuses and counts; a device that receives no
  block when the bank flushes drops it untracked; a note is no chase state). The banks flush after the
  drain's owed note-offs, pedal lifts and live releases and after the drain's end has spared the
  live presses queued, through the same shedding rule a stored render push keeps, so a chase
  sheds no live pedal press queued ahead of it. What reaches the buffer is tracked as stored: a
  chased press is lifted by the next stop, locate or wrap and a chased bend ends the player's
  wheel claim; a refusal is counted, not retried. A stop, a locate or a wrap later in the
  drain drops every chase banked before it, because the position it was folded for is gone. A
  live message queued later in the drain supersedes the banked chases it outdates: the same
  channel and controller, bend or pressure; Reset All Controllers drops the chased bend, channel
  pressure and controller state other than the RP-015 exemptions (0, 32, 7, 10, 70 to 79, 91 to 95) and the registered-parameter family, and keeps the channel's banked registered-parameter
  block: RP-015 nulls the RPN/NRPN selection while the parameter data stays, so the reset
  transforms that block to restore its data and end on the null selection (101 then 100 at 127,
  banked through the fixed-size bank when a registered message was kept). A registered-parameter
  or Data Entry message (6, 38, 96 to 101) drops the channel's whole banked registered-parameter
  block. A release of the player's live holds
  speaks for the player but states no position, so its lift or centred bend
  outdates no banked chase: the chase lands behind it and the instrument ends on
  the stored state. A chase presses pedals only, except the lift a stored
  Reset All Controllers folds to, which never reaches a pedal the player holds, as an edge's
  lift does not. A far locate's re-arm gap can drop the first replayed frame's stored messages as
  late, and a chase leaves that frame's registered-parameter bytes to the pass, so those bytes
  are lost with them: an accepted limit, not a chase duty.
- **A release the event buffer refuses leaves its note held**: the key is down whether or not the
  note-off found room, so the note stays in the sounding set and the next stop, locate, wrap or
  clear owes it again. Dropping the record along with the event turns one refused message into a
  key nothing can ever lift, which is worse than releasing late.
- **A full MIDI buffer sheds channel messages, never a release**: every fixed buffer between the
  store and a plugin (the block-local event buffer at every push site, the arpeggiator, the host
  bridge's retention queue) applies `midi::channel_message_shedding`. Keys, pedal lifts (64, 66,
  67 below 64) and channel mode messages (120 to 127) are never shed. Room comes first from a
  controller, pressure or wheel value a later message on the same key replaces, then from the
  oldest standing value, bends last. Every shed or refused event is counted. A buffer of held
  events alone still refuses, and the refused release stays owed as above. No push the
  render makes (a stored event, a loop seam's note-off or edge lift) sheds a live pedal press
  queued ahead of the render (the drain's queue, its owed payments and edge lifts), because a
  transport edge decides the player's claim from that queue and no later push may falsify it; with
  nothing else to shed, the push is refused and counted, and a refused release or lift stays owed.
  A press the drain's end finds queued therefore arrives unless a discard takes the queue, and an edge's debt spared for it is settled only by that press or a delivered lift, never
  by a stored press after the edge.

## Plugin Delay Compensation

- **Alignment at every summing point**: everything meeting at one point — a track output and its
  siblings at the master, the sends landing on a bus, a bus feeding another bus — arrives having
  waited the same number of frames. A route's hold is the summing point's deepest arrival minus its
  own, and a bus's arrival carries into the point it sums at, so hops add up.
- **A track input is a summing point too**: a track fed by other tracks or buses is a group, and
  what lands on its input has waited the depth of that input like any other contributor. The group's
  own clips are the side that waits, held back to meet them, so a group never leads the tracks
  feeding it. Live input monitored through that track is not held: hearing yourself late is the one
  alignment a DAW must not make.
- **A generator on a strip waits with that strip's own material**: an instrument produces at zero
  wherever it sits, so a generator is held before its output joins the chain signal, and meets the
  routed-in material exactly as a clip does. Its material is summed at its own place in the chain,
  where the signal has already taken the latency of the devices ahead of it, so the hold is the
  depth of the strip's input plus that declared prefix — aimed at the input's depth alone, an
  instrument behind a latent device would lead the very route it was placed to meet. That prefix
  counts every entry ahead of the instrument, generators included, because a latent instrument
  delays the signal passing through it exactly as a latent effect does. The hold is a
  line built control-side and shipped with the splice that places the device, and it takes its pass
  on every block the chain visits that device, bypassed or not — the silence a bypassed instrument
  is handed is what drains the hold on schedule. Every splice ships a fresh silent line and the
  device installs it, so a generator arriving on a strip owes its hold's worth of silence there
  without any line ever being cleared in place.
- **A latent generator holds the strip material passing through it**: an instrument that declares
  latency emits its material that many frames after the events it was asked for, so everything else
  on the strip leaves that device that late as well — the strip's own clips and whatever is routed
  into it alike. It is the same hold a latent effect takes, on the same dry line, taken on every
  block the chain visits the device and bypassed or not, because bypass keeps latency. That hold is
  what makes the summed declared latency of a chain the arrival its strip really has: without it a
  strip carrying an instrument would deliver its material ahead of the figure the graph computed
  for it, and ahead of every sibling the graph held back to meet that figure. The generator's own
  material is not that hold's business — it is produced into the scratch the chain sums in, behind
  the generator's own input hold — so the dry line takes exactly one pass per block, over the chain
  signal and never over that scratch.
- **Bypass keeps latency**: a bypassed latent effect runs its dry line in place of processing. A
  latent generator's dry line runs over the pass-through on every block regardless of bypass, as the
  bullet above states, alongside the generator's own pass into its scratch — bypass only withholds
  that pass, never the dry line. Either way, bypass never triggers a recompensation. Auditioning one
  plugin must not move every other route in the project — the common professional convention, and
  the reason the dry line is built with the latency rather than with the device.
- **A body that declares its own figure declares its own bypass with it**: a built-in the engine
  reads a latency off — rather than one a host publishes a figure for — declares 0 while it is
  bypassed and its reported figure otherwise, so its bypass does move its figure and does re-aim the
  pass. The convention above still holds for everything whose figure the engine cannot re-read,
  which is every hosted plugin. What forces the exception is that such a body has a second carrier:
  the same device runs in Web Audio, where a bypass is a true bypass and the renderer's own reading
  drops a bypassed device, so a native declaration under bypass would flam every web strip beside it
  by the whole figure. The cost is one bounded re-aim of the native mix per A/B, which is the re-aim
  the web schedule already takes for the same bypass. Such a body carries no dry line at all,
  because the bypassed pass is already the identity for it: the pass a line is read on is the pass
  the body declares 0 on, so the bullet below stays true rather than gaining an exception.
- **Every line is written on every block it renders**: a route line and a dry line alike take
  exactly one pass per block — read-and-write while they hold, write-only otherwise. A route line
  holding nothing is fed rather than skipped, and a dry line is fed on every block the chain visits
  its device, including the blocks a shadowed or otherwise skipped device is passed over. So a line
  always holds the last frames of the signal its route carries, a change of hold is a read-offset
  jump into audio that is already current, and neither a re-aiming nor a bypass can open a hole of
  silence or replay audio from an earlier part of the session.
- **Every line is sized at the ceiling and re-aimed in place**: a route line and a dry line alike
  are built to hold anything the ceiling admits, so no change of figure ever needs a new ring. A
  device's declared latency moving is therefore a read-offset jump into audio that line is already
  holding, exactly like a recompensation — one bounded repeat or skip of the difference, never a
  hold's worth of silence. Swapping a fresh ring in would empty the line the graph has been keeping
  current, which is the very thing the rule above exists to prevent.
- **A detached device's line restarts from silence**: a device can be left holding no placement at
  all — the strip it sat on removed under it, or a hosted plugin taken off the strip that
  borrowed it — and nothing then feeds or reads its dry line. That is the one break in the rule
  above, so it is the one place the dry line is cleared, and it stays silent until a chain
  takes the device again and starts feeding it. The clear is taken on every transition into
  detachment, bounded by the latency declared then. A generator's input hold is never cleared
  in place: the splice that places the device ships a fresh silent line and installs it, so
  the hold a detached generator still owns is replaced, not restarted.
- **A hold is only as deep as the history behind the write head**: a device goes on declaring while
  it waits, and a figure can also arrive a block after a strip has taken it back but before that
  strip has fed its line. Either way a hold reaching further back than the last restart lands on
  slots that still carry the audio of the strip the device left, so a line owes silence for any hold
  deeper than the frames fed since that restart — wherever its device sits when the figure arrives.
  The line itself owns that rule, so no caller can aim one past its own history; a route line and a
  dry line fed since it was built are covered to their capacity and never pay it.
- **A ceiling, and a count**: compensation past the ceiling clamps and is counted in the timeline's
  real-time diagnostics, alongside the deepest arrival the graph was asked for. The count covers
  every line the ceiling cut short — a route line, and the dry line of a device declaring past it,
  which a strip aligning every route perfectly still runs. Only a placed device runs such a line: a
  detached one is fed and read by nothing and adds nothing to any summing point's depth, so its
  declaration is counted once a chain takes it and not before. A hold that could not be taken is
  reported, never silently misaligned.
- **Lines are built control-side**: every delay line reaches the callback owning its buffers, and one
  the callback declines or gives up leaves over the ADR 0020 retirement route. A latency figure and
  a line to hold a bypassed pass at it travel on one command, so no caller can publish one without
  the other; the control thread cannot see whether the device already runs a line, so it ships one
  whenever the figure is non-zero and the callback returns whichever is spare.
- **What dirties compensation**: a change to declared latency, to the device chains, or to the shape
  of the routing graph. Gain, pan, mute, solo, bypass and transport do not. A bypass of a body that
  declares its own figure dirties it through that figure, not through the bypass: the bypass moves
  what the device declares, and it is the moved declaration that re-aims the pass.

## Verification

Nightly owns the complete unit suite and its coverage; PR CI owns the broader crate suites. Locally run only the exact changed spec or filtered Rust test.

```bash
pnpm guard --profile focused -- pnpm cargo:test --package daw-engine <filter>
```
