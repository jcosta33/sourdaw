use super::super::sessions::ProviderCredentialSession;
use zeroize::Zeroizing;

/// Compiles only while the stored credential keeps its zeroize-on-drop type.
pub(super) fn credential_type_is_zeroizing(
    session: &ProviderCredentialSession,
) -> &Zeroizing<String> {
    &session.api_key
}
