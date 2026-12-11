//! The live controller and pressure values a hosted instrument has not
//! received, and the debts that put them right.
//!
//! A controller or channel pressure the player moved is a standing value on
//! the instrument: it keeps the last value it received until the player moves
//! it again. A value the device refused at the door, a bypass or a removal
//! discarded unread, or a full buffer shed before the instrument read it
//! leaves the instrument on the older value, and nothing would move it until
//! the player did. So each such value is owed, as the ledger of
//! [`crate::midi::stored_pedals::StoredPedals`] owes a bend: the latest one per
//! channel and controller (and per channel for pressure), paid at the head of
//! the first block the device is handed, and kept owed until a value of that
//! controller reaches the instrument after its payment was queued.
//!
//! Never owed:
//!
//! - the pedals (64, 66, 67) have the lift ledger, which owes a lift, not the
//!   latest value;
//! - the channel mode messages (120 to 127) are commands, and Reset All
//!   Controllers has its own ledger, and drops the values owed before it on
//!   its channel;
//! - the registered and non-registered parameter family (6, 38, 96 to 101)
//!   are messages to a state machine. Replaying the latest value of one at a
//!   later block head, out of order with its selecting messages, could select
//!   or write the wrong parameter.
//!
//! Fixed inline arrays, because the audio thread sets and walks them.

use crate::plugin_slot::{MidiChannelMessage, MidiNoteEvent};

const CHANNELS: usize = 16;
const CONTROLLERS: usize = 128;
const CONTROLLER_RESET_ALL: u8 = 121;

/// Controllers with a ledger of their own, or that are messages to a state
/// machine, and so never owed as a latest value.
fn is_excluded(controller: u8) -> bool {
    matches!(controller, 6 | 38 | 64 | 66 | 67 | 96..=101 | 120..=127)
}

/// What a live message sets, when it is owed as a latest value.
#[derive(Clone, Copy)]
enum Setting {
    Controller { channel: usize, controller: usize },
    Pressure { channel: usize },
}

fn setting(event: &MidiNoteEvent) -> Option<(Setting, u8)> {
    let channel = usize::try_from(event.channel)
        .ok()
        .filter(|&channel| channel < CHANNELS)?;
    match event.message {
        MidiChannelMessage::ControlChange { controller, value } if !is_excluded(controller) => {
            Some((
                Setting::Controller {
                    channel,
                    controller: usize::from(controller),
                },
                value,
            ))
        }
        MidiChannelMessage::ChannelPressure { value } => {
            Some((Setting::Pressure { channel }, value))
        }
        _ => None,
    }
}

/// One value per channel and controller, with a bit set where it is held, and
/// the same per channel for pressure.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Values {
    controller: [[u8; CONTROLLERS]; CHANNELS],
    controllers: [u128; CHANNELS],
    pressure: [u8; CHANNELS],
    pressures: u16,
}

impl Values {
    const EMPTY: Self = Self {
        controller: [[0; CONTROLLERS]; CHANNELS],
        controllers: [0; CHANNELS],
        pressure: [0; CHANNELS],
        pressures: 0,
    };

    fn set(&mut self, setting: Setting, value: u8) {
        match setting {
            Setting::Controller {
                channel,
                controller,
            } => {
                self.controller[channel][controller] = value;
                self.controllers[channel] |= 1u128 << controller;
            }
            Setting::Pressure { channel } => {
                self.pressure[channel] = value;
                self.pressures |= 1u16 << channel;
            }
        }
    }

    fn clear(&mut self, setting: Setting) {
        match setting {
            Setting::Controller {
                channel,
                controller,
            } => self.controllers[channel] &= !(1u128 << controller),
            Setting::Pressure { channel } => self.pressures &= !(1u16 << channel),
        }
    }

    fn is_empty(&self) -> bool {
        self.pressures == 0 && self.controllers.iter().all(|held| *held == 0)
    }

    /// Every setting held in `self` and not in `except`, with its value.
    fn for_each_not_in(&self, except: &Marks, mut visit: impl FnMut(Setting, u8)) {
        for channel in 0..CHANNELS {
            let mut held = self.controllers[channel] & !except.controllers[channel];
            while held != 0 {
                let controller = held.trailing_zeros() as usize;
                held &= held - 1;
                visit(
                    Setting::Controller {
                        channel,
                        controller,
                    },
                    self.controller[channel][controller],
                );
            }
            if self.pressures & !except.pressures & (1u16 << channel) != 0 {
                visit(Setting::Pressure { channel }, self.pressure[channel]);
            }
        }
    }
}

/// A set of settings, without values.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Marks {
    controllers: [u128; CHANNELS],
    pressures: u16,
}

impl Marks {
    const EMPTY: Self = Self {
        controllers: [0; CHANNELS],
        pressures: 0,
    };

    fn insert(&mut self, setting: Setting) {
        match setting {
            Setting::Controller {
                channel,
                controller,
            } => self.controllers[channel] |= 1u128 << controller,
            Setting::Pressure { channel } => self.pressures |= 1u16 << channel,
        }
    }

    fn remove(&mut self, setting: Setting) {
        match setting {
            Setting::Controller {
                channel,
                controller,
            } => self.controllers[channel] &= !(1u128 << controller),
            Setting::Pressure { channel } => self.pressures &= !(1u16 << channel),
        }
    }
}

/// The latest live controller and pressure values the instrument is owed, and
/// those still queued for it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LiveControllers {
    /// The latest value queued for the device, live, on each setting.
    queued: Values,
    /// The latest value the device refused, a discard took or a full buffer
    /// shed, on each setting, still to reach the instrument.
    owed: Values,
    /// The owed settings whose payment is queued for the next block. A payment
    /// stays owed until a value of its setting reaches the instrument.
    paying: Marks,
}

impl Default for LiveControllers {
    fn default() -> Self {
        Self {
            queued: Values::EMPTY,
            owed: Values::EMPTY,
            paying: Marks::EMPTY,
        }
    }
}

impl LiveControllers {
    /// Note one live message queued for the device. A newer value of a setting
    /// whose older one is owed carries the player's position now, so it
    /// supersedes that debt, and its own refusal, discard or shed owes it.
    pub fn queue_live(&mut self, event: &MidiNoteEvent) {
        self.forget_before_reset(event);
        let Some((setting, value)) = setting(event) else {
            return;
        };
        self.queued.set(setting, value);
        self.owed.clear(setting);
        self.paying.remove(setting);
    }

    /// Note one live message the device refused at the door: it is the
    /// setting's latest value, later than any value still queued for it.
    pub fn refuse_live(&mut self, event: &MidiNoteEvent) {
        self.forget_before_reset(event);
        let Some((setting, value)) = setting(event) else {
            return;
        };
        self.queued.clear(setting);
        self.owe(setting, value);
    }

    /// A Reset All Controllers on a channel resets its controllers and its
    /// channel pressure (MIDI RP-015), so every value owed or queued from before
    /// it is dropped: paid after it, it would undo the reset. This runs when the
    /// reset is queued or refused, which a discard of its queue then follows
    /// with only the values queued after it.
    fn forget_before_reset(&mut self, event: &MidiNoteEvent) {
        let MidiChannelMessage::ControlChange {
            controller: CONTROLLER_RESET_ALL,
            ..
        } = event.message
        else {
            return;
        };
        let Some(channel) = usize::try_from(event.channel)
            .ok()
            .filter(|&channel| channel < CHANNELS)
        else {
            return;
        };
        let pressure = 1u16 << channel;
        for values in [&mut self.queued, &mut self.owed] {
            values.controllers[channel] = 0;
            values.pressures &= !pressure;
        }
        self.paying.controllers[channel] = 0;
        self.paying.pressures &= !pressure;
    }

    fn owe(&mut self, setting: Setting, value: u8) {
        self.owed.set(setting, value);
        self.paying.remove(setting);
    }

    /// Settle the queue against the events the instrument was handed. A
    /// payment queued is settled by any value of its setting arriving, and a
    /// queued live value of a setting no value of reached the instrument was
    /// shed by a full buffer: it is owed.
    pub fn confirm_queued_live(&mut self, delivered: &[MidiNoteEvent]) {
        if self.queued.is_empty() && self.paying == Marks::EMPTY {
            return;
        }
        let mut arrived = Marks::EMPTY;
        for event in delivered {
            if let Some((setting, _)) = setting(event) {
                arrived.insert(setting);
            }
        }
        self.settle_paid(&arrived);
        self.owe_queued_except(&arrived);
        self.forget_queue();
    }

    fn settle_paid(&mut self, arrived: &Marks) {
        for channel in 0..CHANNELS {
            let paid = self.paying.controllers[channel] & arrived.controllers[channel];
            self.owed.controllers[channel] &= !paid;
        }
        self.owed.pressures &= !(self.paying.pressures & arrived.pressures);
    }

    /// Answer the queued live values a discard took unread, as a refusal does.
    pub fn forget_queued_live(&mut self) {
        if self.queued.is_empty() && self.paying == Marks::EMPTY {
            return;
        }
        self.owe_queued_except(&Marks::EMPTY);
        self.forget_queue();
    }

    fn owe_queued_except(&mut self, except: &Marks) {
        let queued = self.queued;
        queued.for_each_not_in(except, |setting, value| self.owe(setting, value));
    }

    /// Forget the queued values and the payments the queue carried.
    fn forget_queue(&mut self) {
        self.queued.controllers = [0; CHANNELS];
        self.queued.pressures = 0;
        self.paying = Marks::EMPTY;
    }

    /// Queue, through `push`, each owed value no queue carries yet, answering
    /// whether any was queued. One `push` refuses stays owed and unpaid, and
    /// is paid at the next block.
    pub fn pay_owed(&mut self, mut push: impl FnMut(MidiNoteEvent) -> bool) -> bool {
        let mut queued = false;
        let owed = self.owed;
        let paying = self.paying;
        owed.for_each_not_in(&paying, |setting, value| {
            let (channel, message) = match setting {
                Setting::Controller {
                    channel,
                    controller,
                } => (
                    channel,
                    MidiChannelMessage::ControlChange {
                        controller: controller as u8,
                        value,
                    },
                ),
                Setting::Pressure { channel } => {
                    (channel, MidiChannelMessage::ChannelPressure { value })
                }
            };
            if push(MidiNoteEvent::channel_message(channel as i16, message)) {
                self.paying.insert(setting);
                queued = true;
            }
        });
        queued
    }

    /// Whether a value is owed that no queue carries yet.
    pub fn owes_unpaid(&self) -> bool {
        let unpaid_controller = self
            .owed
            .controllers
            .iter()
            .zip(self.paying.controllers)
            .any(|(owed, paying)| owed & !paying != 0);
        unpaid_controller || self.owed.pressures & !self.paying.pressures != 0
    }

    /// Whether any value is owed, paid or not.
    #[cfg(test)]
    pub(crate) fn owes_any(&self) -> bool {
        !self.owed.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cc(channel: i16, controller: u8, value: u8) -> MidiNoteEvent {
        MidiNoteEvent::channel_message(
            channel,
            MidiChannelMessage::ControlChange { controller, value },
        )
    }

    fn pressure(channel: i16, value: u8) -> MidiNoteEvent {
        MidiNoteEvent::channel_message(channel, MidiChannelMessage::ChannelPressure { value })
    }

    fn pay(controllers: &mut LiveControllers) -> Vec<MidiNoteEvent> {
        let mut paid = Vec::new();
        controllers.pay_owed(|event| {
            paid.push(event);
            true
        });
        paid
    }

    fn values(events: &[MidiNoteEvent]) -> Vec<(i16, MidiChannelMessage)> {
        events
            .iter()
            .map(|event| (event.channel, event.message))
            .collect()
    }

    fn cc_message(controller: u8, value: u8) -> MidiChannelMessage {
        MidiChannelMessage::ControlChange { controller, value }
    }

    #[test]
    fn a_refused_controller_is_owed_as_its_latest_refused_value() {
        let mut owed = LiveControllers::default();
        owed.refuse_live(&cc(3, 1, 10));
        owed.refuse_live(&cc(3, 1, 90));
        assert_eq!(
            values(&pay(&mut owed)),
            vec![(3, cc_message(1, 90))],
            "the latest refused value is the one owed"
        );
    }

    #[test]
    fn every_channel_and_controller_is_owed_on_its_own() {
        let mut owed = LiveControllers::default();
        owed.refuse_live(&cc(0, 1, 1));
        owed.refuse_live(&cc(15, 119, 2));
        owed.refuse_live(&cc(15, 1, 3));
        owed.refuse_live(&cc(7, 74, 4));
        let mut paid = values(&pay(&mut owed));
        paid.sort_by_key(|(channel, message)| match message {
            MidiChannelMessage::ControlChange { controller, .. } => (*channel, *controller),
            _ => (*channel, 0),
        });
        assert_eq!(
            paid,
            vec![
                (0, cc_message(1, 1)),
                (7, cc_message(74, 4)),
                (15, cc_message(1, 3)),
                (15, cc_message(119, 2)),
            ]
        );
    }

    #[test]
    fn a_refused_pressure_is_owed_per_channel() {
        let mut owed = LiveControllers::default();
        owed.refuse_live(&pressure(2, 40));
        owed.refuse_live(&pressure(2, 50));
        owed.refuse_live(&pressure(15, 60));
        assert_eq!(
            values(&pay(&mut owed)),
            vec![
                (2, MidiChannelMessage::ChannelPressure { value: 50 }),
                (15, MidiChannelMessage::ChannelPressure { value: 60 }),
            ]
        );
    }

    #[test]
    fn pedals_mode_messages_and_the_parameter_family_are_never_owed() {
        let mut owed = LiveControllers::default();
        for controller in [6, 38, 64, 66, 67, 96, 97, 98, 99, 100, 101] {
            owed.refuse_live(&cc(0, controller, 5));
        }
        for controller in 120..=127 {
            owed.refuse_live(&cc(0, controller, 5));
        }
        owed.refuse_live(&cc(0, 5, 5));
        owed.refuse_live(&cc(0, 95, 5));
        owed.refuse_live(&cc(0, 102, 5));
        owed.refuse_live(&cc(0, 119, 5));
        let mut owed_controllers: Vec<u8> = pay(&mut owed)
            .iter()
            .filter_map(|event| match event.message {
                MidiChannelMessage::ControlChange { controller, .. } => Some(controller),
                _ => None,
            })
            .collect();
        owed_controllers.sort_unstable();
        assert_eq!(owed_controllers, vec![5, 95, 102, 119]);
    }

    #[test]
    fn a_discarded_queue_owes_the_latest_queued_value_of_each_setting() {
        let mut owed = LiveControllers::default();
        owed.queue_live(&cc(1, 1, 10));
        owed.queue_live(&cc(1, 1, 20));
        owed.queue_live(&cc(1, 2, 30));
        owed.queue_live(&pressure(1, 40));
        owed.forget_queued_live();
        assert_eq!(
            values(&pay(&mut owed)),
            vec![
                (1, cc_message(1, 20)),
                (1, cc_message(2, 30)),
                (1, MidiChannelMessage::ChannelPressure { value: 40 }),
            ]
        );
    }

    #[test]
    fn a_delivered_queue_owes_nothing() {
        let mut owed = LiveControllers::default();
        let queue = [cc(1, 1, 10), pressure(1, 40)];
        for event in &queue {
            owed.queue_live(event);
        }
        owed.confirm_queued_live(&queue);
        assert!(!owed.owes_any());
        owed.forget_queued_live();
        assert!(
            !owed.owes_any(),
            "a settled queue leaves nothing to discard"
        );
    }

    #[test]
    fn a_value_the_buffer_shed_is_owed_unless_one_of_its_setting_arrived() {
        let mut owed = LiveControllers::default();
        owed.queue_live(&cc(1, 1, 10));
        owed.queue_live(&cc(2, 1, 20));
        owed.queue_live(&pressure(3, 30));
        owed.confirm_queued_live(&[cc(2, 1, 20)]);
        assert_eq!(
            values(&pay(&mut owed)),
            vec![
                (1, cc_message(1, 10)),
                (3, MidiChannelMessage::ChannelPressure { value: 30 }),
            ]
        );
    }

    #[test]
    fn a_newer_value_supersedes_an_owed_one() {
        let mut owed = LiveControllers::default();
        owed.refuse_live(&cc(0, 1, 10));
        owed.refuse_live(&pressure(0, 11));
        owed.queue_live(&cc(0, 1, 90));
        owed.queue_live(&pressure(0, 91));
        assert!(!owed.owes_unpaid(), "the newer value carries the position");
        owed.confirm_queued_live(&[cc(0, 1, 90), pressure(0, 91)]);
        assert!(!owed.owes_any());
    }

    #[test]
    fn a_newer_value_that_is_refused_is_owed_in_place_of_the_older_one() {
        let mut owed = LiveControllers::default();
        owed.refuse_live(&cc(0, 1, 10));
        owed.queue_live(&cc(0, 1, 90));
        owed.refuse_live(&cc(0, 1, 95));
        assert_eq!(values(&pay(&mut owed)), vec![(0, cc_message(1, 95))]);
    }

    #[test]
    fn a_payment_stays_owed_until_a_value_of_its_setting_reaches_the_instrument() {
        let mut owed = LiveControllers::default();
        owed.refuse_live(&cc(0, 1, 10));
        owed.refuse_live(&pressure(4, 20));
        let payment = pay(&mut owed);
        assert!(!owed.owes_unpaid(), "a queued payment is not unpaid");
        owed.confirm_queued_live(&[payment[0]]);
        assert!(
            owed.owes_any(),
            "only the controller arrived, not the pressure"
        );
        assert_eq!(
            values(&pay(&mut owed)),
            vec![(4, MidiChannelMessage::ChannelPressure { value: 20 })]
        );
        owed.confirm_queued_live(&[pressure(4, 20)]);
        assert!(!owed.owes_any());
    }

    #[test]
    fn a_payment_that_never_arrived_is_paid_again() {
        let mut owed = LiveControllers::default();
        owed.refuse_live(&cc(0, 1, 10));
        pay(&mut owed);
        owed.confirm_queued_live(&[]);
        assert_eq!(values(&pay(&mut owed)), vec![(0, cc_message(1, 10))]);
    }

    #[test]
    fn a_payment_the_buffer_refuses_stays_owed_and_unpaid() {
        let mut owed = LiveControllers::default();
        owed.refuse_live(&cc(0, 1, 10));
        assert!(!owed.pay_owed(|_| false));
        assert!(owed.owes_unpaid());
    }

    #[test]
    fn a_value_of_another_channel_settles_nothing() {
        let mut owed = LiveControllers::default();
        owed.refuse_live(&cc(0, 1, 10));
        pay(&mut owed);
        owed.confirm_queued_live(&[cc(1, 1, 10), cc(0, 2, 10)]);
        assert!(owed.owes_any());
    }

    #[test]
    fn a_payment_settles_on_the_channel_it_was_owed_on() {
        let mut owed = LiveControllers::default();
        owed.refuse_live(&cc(9, 74, 10));
        owed.refuse_live(&cc(15, 1, 20));
        owed.refuse_live(&pressure(15, 30));
        pay(&mut owed);
        owed.confirm_queued_live(&[cc(9, 74, 10), cc(15, 1, 20), pressure(15, 30)]);
        assert!(!owed.owes_any());
    }

    #[test]
    fn a_newer_value_on_any_channel_supersedes_an_owed_one() {
        let mut owed = LiveControllers::default();
        owed.refuse_live(&cc(9, 74, 10));
        owed.refuse_live(&pressure(15, 20));
        owed.queue_live(&cc(9, 74, 90));
        owed.queue_live(&pressure(15, 30));
        assert!(!owed.owes_any(), "the newer values carry the position");
    }

    #[test]
    fn a_value_refused_after_its_payment_was_queued_is_paid_in_its_place() {
        let mut owed = LiveControllers::default();
        owed.refuse_live(&cc(9, 74, 10));
        owed.refuse_live(&pressure(15, 20));
        pay(&mut owed);
        owed.refuse_live(&cc(9, 74, 50));
        owed.refuse_live(&pressure(15, 30));
        assert!(
            owed.owes_unpaid(),
            "the newer value is not in any queue yet"
        );
        assert_eq!(
            values(&pay(&mut owed)),
            vec![
                (9, cc_message(74, 50)),
                (15, MidiChannelMessage::ChannelPressure { value: 30 }),
            ]
        );
    }

    #[test]
    fn a_value_refused_after_an_older_one_was_queued_is_owed_when_the_older_one_is_shed() {
        let mut owed = LiveControllers::default();
        owed.queue_live(&cc(1, 1, 10));
        owed.refuse_live(&cc(1, 1, 90));
        owed.confirm_queued_live(&[]);
        assert_eq!(values(&pay(&mut owed)), vec![(1, cc_message(1, 90))]);
    }

    #[test]
    fn a_payment_a_discard_took_is_paid_again() {
        let mut owed = LiveControllers::default();
        owed.refuse_live(&cc(0, 1, 10));
        pay(&mut owed);
        owed.forget_queued_live();
        assert_eq!(values(&pay(&mut owed)), vec![(0, cc_message(1, 10))]);
    }

    #[test]
    fn a_payment_already_queued_is_not_queued_again_and_the_answer_says_whether_one_was() {
        let mut owed = LiveControllers::default();
        assert!(!owed.pay_owed(|_| true), "nothing is owed");
        owed.refuse_live(&cc(0, 1, 10));
        assert!(owed.pay_owed(|_| true), "the payment was queued");
        assert!(!owed.pay_owed(|_| true), "it is queued already");
    }

    #[test]
    fn a_refused_pressure_is_unpaid_until_it_is_queued() {
        let mut owed = LiveControllers::default();
        owed.refuse_live(&pressure(3, 5));
        assert!(owed.owes_unpaid());
        pay(&mut owed);
        assert!(!owed.owes_unpaid());
    }

    #[test]
    fn a_reset_drops_what_was_owed_or_queued_before_it_on_its_channel_alone() {
        let mut owed = LiveControllers::default();
        owed.refuse_live(&cc(2, 1, 10));
        owed.refuse_live(&pressure(2, 11));
        owed.refuse_live(&cc(3, 1, 12));
        owed.queue_live(&cc(2, 74, 13));
        owed.refuse_live(&cc(2, 121, 0));
        owed.forget_queued_live();
        assert_eq!(values(&pay(&mut owed)), vec![(3, cc_message(1, 12))]);
    }

    #[test]
    fn a_value_after_a_queued_reset_is_owed_when_its_queue_is_discarded() {
        let mut owed = LiveControllers::default();
        owed.queue_live(&cc(2, 1, 10));
        owed.queue_live(&cc(2, 121, 0));
        owed.queue_live(&cc(2, 1, 20));
        owed.forget_queued_live();
        assert_eq!(values(&pay(&mut owed)), vec![(2, cc_message(1, 20))]);
    }

    #[test]
    fn a_message_off_the_sixteen_channels_is_owed_nothing() {
        let mut owed = LiveControllers::default();
        owed.refuse_live(&cc(16, 1, 10));
        owed.refuse_live(&cc(-1, 1, 10));
        owed.refuse_live(&pressure(16, 10));
        assert!(!owed.owes_any());
    }
}
