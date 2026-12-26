use serde::Serialize;
use std::time::Duration;

pub(crate) const OPENAI_ADAPTER_ID: &str = "builtin.openai-compatible.chat-completions.v1";
pub(crate) const OPENAI_RESPONSES_ADAPTER_ID: &str = "builtin.openai.responses.v1";
pub(crate) const ANTHROPIC_ADAPTER_ID: &str = "builtin.anthropic.messages.v1";
pub(crate) const OPENAI_ORIGIN: &str = "https://api.openai.com";
pub(crate) const ANTHROPIC_ORIGIN: &str = "https://api.anthropic.com";
pub(crate) const MAX_REQUEST_BODY_BYTES: usize = 1024 * 1024;
pub(crate) const MAX_RESPONSE_BODY_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const MAX_RESPONSE_EVENT_BYTES: usize = 64 * 1024;
pub(crate) const MAX_RESPONSE_EVENTS: u32 = 8192;
pub(crate) const MAX_API_KEY_BYTES: usize = 16 * 1024;
pub(crate) const MAX_CANCELLATION_ENTRIES: usize = 256;
pub(crate) const MAX_CREDENTIAL_SESSIONS: usize = 8;
pub(crate) const CANCELLATION_TOMBSTONE_TTL: Duration = Duration::from_secs(30);

#[derive(Clone, Serialize)]
#[serde(tag = "event", content = "data", rename_all = "kebab-case")]
pub enum ProviderGatewayEvent {
    ResponseStart {
        #[serde(rename = "requestId")]
        request_id: String,
        sequence: u32,
        status: u16,
        #[serde(rename = "contentType")]
        content_type: Option<String>,
    },
    BodyChunk {
        #[serde(rename = "requestId")]
        request_id: String,
        sequence: u32,
        bytes: Vec<u8>,
    },
    Done {
        #[serde(rename = "requestId")]
        request_id: String,
        sequence: u32,
    },
}
