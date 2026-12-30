use crate::vst3_host::{MessageTarget, Vst3HostContext, Vst3Message};
use vst3::ComWrapper;
use vst3::Steinberg::Vst::IMessage;

#[test]
fn a_deferred_message_is_handed_to_the_control_path_with_its_destination() {
    let context = Vst3HostContext::new();
    let message = ComWrapper::new(Vst3Message::default())
        .to_com_ptr::<IMessage>()
        .expect("a host message implements IMessage");

    assert!(context.defer_message(MessageTarget::Controller, message));

    let taken = context.state.take_deferred_messages();
    assert_eq!(taken.len(), 1);
    assert_eq!(taken[0].target, MessageTarget::Controller);
    assert!(
        context.state.take_deferred_messages().is_empty(),
        "a delivered message is not delivered twice"
    );
}
