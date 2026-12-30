//! Why a run's turn failed: a login the user must refresh, a transient provider hiccup that
//! may retry itself, a usage limit (the limit path's own to run), or anything else. One
//! classifier for the run's `error` event, so the thread can offer the right actions: sign in
//! beside Retry for a login, and a plain Retry for the rest. Auth wins over transient, and a
//! usage limit wins over both: a limit is never a transient hiccup.

use super::limits;

/// How a failed run is served to the thread: `"auth"` (with the harness's login command when
/// one is known), `"transient"`, `"limit"` (carries no data of its own; the `limited` event
/// already runs that UI), or `"other"`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FailureClass {
    Limit,
    Auth,
    Transient,
    Other,
}

impl FailureClass {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            FailureClass::Limit => "limit",
            FailureClass::Auth => "auth",
            FailureClass::Transient => "transient",
            FailureClass::Other => "other",
        }
    }
}

/// Auth wording PandaCode itself raises for a harness that never signed in. Every message
/// names its login command, so the prefix doubles as the class and the text is the guidance.
fn sign_in_message(provider: &str) -> Option<&'static str> {
    Some(match provider {
        "muse" => super::muse::SIGN_IN,
        "grok" => super::acp::GROK_SIGN_IN,
        "antigravity" => super::acp::ANTIGRAVITY_SIGN_IN,
        "commandcode" => super::commandcode::SIGN_IN,
        "cline" => super::cline::SIGN_IN,
        "kilo" => super::kilo::SIGN_IN,
        "devin" => super::devin::SIGN_IN,
        "cursor" => super::cursor::SIGN_IN,
        _ => return None,
    })
}

/// The terminal command that signs a harness in, for a login the user must refresh. Only
/// commands PandaCode itself documents per harness are named; key-based relays (GLM, MiMo,
/// Alibaba) and unknown harnesses have none here, and their keys live in Settings instead.
pub(crate) fn login_command(provider: &str) -> Option<&'static str> {
    Some(match provider {
        "claude" => "claude auth login",
        "codex" => "codex login",
        "github-copilot" => "copilot login",
        "muse" => "muse login",
        "grok" => "grok login",
        "antigravity" => "agy acp --login",
        "commandcode" => "command-code login",
        "cline" => "cline auth",
        "kilo" => "kilo auth login",
        "devin" => "devin auth login",
        "cursor" => "cursor-agent login",
        _ => return None,
    })
}

/// The same unrecoverable login in other harnesses' words, beyond the pool's matchers: the
/// generic ACP refusal ("… requires authentication"), a harness that reports itself signed
/// out, and a Claude Code login that has run out ("run /login").
fn auth_wording(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    ["requires authentication", "requires sign-in", "is not signed in", "not signed in", "invalid api key", "/login"]
        .iter()
        .any(|needle| lower.contains(needle))
}

/// A usage limit that ended the run as an error instead of a `limited` event. Quota, credit
/// and rate-limit wordings: the limit path owns them, so they are never transient.
fn limit_wording(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    [
        "usage limit",
        "usage_limit",
        "rate limit",
        "rate_limit",
        "too many requests",
        "429",
        "quota",
        "out of credits",
        "insufficient credits",
        "credit balance",
        "upgrade to pro",
        "resource_exhausted",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// A provider or network hiccup worth running the same turn again when nothing was emitted
/// yet: 5xx and overloaded servers, timeouts and broken connections. Auth and billing wordings
/// belong to their own classes and are matched first.
fn transient_wording(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    [
        "overloaded",
        "unavailable",
        "500 ",
        "502",
        "503",
        "529",
        "internal server error",
        "bad gateway",
        "timed out",
        "timeout",
        "network",
        "connection",
        "econnreset",
        "econnrefused",
        "socket hang up",
        "fetch failed",
        "stream was interrupted",
        "temporarily",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

pub(crate) fn no_internet(error: &str) -> bool {
    offline(error) && {
        let lower = error.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or_default().to_ascii_lowercase();
        ["enotfound", "eai_again", "enetunreach", "enetdown", "check your internet", "dns error", "failed to lookup address", "network is unreachable"]
            .iter()
            .any(|needle| lower.contains(needle))
    }
}

pub(crate) fn offline(error: &str) -> bool {
    let first = error.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or_default().replace('\u{2019}', "'");
    let lower = first.to_ascii_lowercase();
    let lost = [
        "enotfound",
        "eai_again",
        "enetunreach",
        "enetdown",
        "ehostunreach",
        "econnrefused",
        "etimedout",
        "can't reach the api server",
        "unable to connect to api",
        "check your internet",
        "internet connection",
        "connection error",
        "fetch failed",
        "dns error",
        "failed to lookup address",
        "network is unreachable",
        "error sending request for url",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
        || lower.starts_with("workspace routing discovery failed") && error.contains("error sending request for url");
    lost && !limit_wording(&first) && !limits::auth_failure_message(&first) && !auth_wording(&first) && !super::diagnostics::blocked(&first)
}

/// Classifies a failed run's error. A limit wins (it is never retried into a hiccup), then a
/// login (`auth`), then `transient`, then `other`. `provider` picks the harness's own
/// sign-in message, whose text also appears verbatim at the head of its errors.
pub(crate) fn classify(provider: &str, error: &str) -> FailureClass {
    if offline(error) {
        return FailureClass::Transient;
    }
    if limit_wording(error) {
        return FailureClass::Limit;
    }
    if limits::auth_failure_message(error)
        || auth_wording(error)
        || sign_in_message(provider).is_some_and(|sign_in| error.starts_with(sign_in))
    {
        return FailureClass::Auth;
    }
    if transient_wording(error) {
        return FailureClass::Transient;
    }
    FailureClass::Other
}

#[cfg(test)]
mod tests {
    use super::super::{acp, commandcode, cline, cursor, devin, kilo, muse};
    use super::*;

    #[test]
    fn auth_wins_over_transient_and_everything_else() {
        // A refresh failure that arrived over a broken connection.
        assert_eq!(classify("codex", "Your access token could not be refreshed because the network was unreachable."), FailureClass::Auth);
        assert_eq!(classify("claude", "unauthorized: connection reset by peer"), FailureClass::Auth);
        assert_eq!(classify("muse", muse::SIGN_IN), FailureClass::Auth);
    }

    #[test]
    fn each_harness_sign_in_message_classifies_as_auth() {
        for (provider, error) in [
            ("muse", muse::SIGN_IN),
            ("grok", acp::GROK_SIGN_IN),
            ("antigravity", &format!("{} (The server said: ACP session creation: -32000)", acp::ANTIGRAVITY_SIGN_IN)),
            ("commandcode", commandcode::SIGN_IN),
            ("cline", cline::SIGN_IN),
            ("kilo", kilo::SIGN_IN),
            ("devin", devin::SIGN_IN),
            ("cursor", cursor::SIGN_IN),
            ("opencode", "opencode requires authentication. Sign in using its own CLI or official extension, then retry."),
            ("github-copilot", "GitHub Copilot CLI requires sign-in. Run `copilot login` in a terminal, then retry."),
        ] {
            assert_eq!(classify(provider, error), FailureClass::Auth, "{provider}: {error}");
        }
    }

    #[test]
    fn raw_auth_text_and_stderr_tails_classify_as_auth() {
        // Claude Code's own words, including one carried in a harness-exit stderr tail.
        assert_eq!(classify("claude", "Invalid API key · Please run /login to fix"), FailureClass::Auth);
        assert_eq!(
            classify(
                "claude",
                "Agent exited before a valid response (exit status 1). Last output:\nkimi: OAuth token has expired. Please run /login again."
            ),
            FailureClass::Auth
        );
        assert_eq!(classify("codex", "Stream error: authentication required"), FailureClass::Auth);
        assert_eq!(classify("codex", "unauthorized"), FailureClass::Auth);
    }

    #[test]
    fn transient_wording_never_retries_a_login_and_versa() {
        for error in [
            "API Error: 529 Overloaded",
            "503 Service Unavailable",
            "Request timed out after 60 s",
            "stream was interrupted",
            "Connection error.",
            "ECONNRESET while reading the response",
            "Internal server error",
        ] {
            assert_eq!(classify("claude", error), FailureClass::Transient, "{error}");
        }
    }

    #[test]
    fn a_lost_internet_connection_is_transient_and_a_login_or_limit_is_not() {
        for error in [
            "API Error: Can't reach the API server \u{2014} check your internet or DNS (ENOTFOUND)",
            "API Error: Can't reach the API server \u{2014} check your internet or DNS (ENOTFOUND)\nDetails:\nWarning: claude.ai MCP servers blocked by enterprise policy: claude.ai Canva",
            "API Error: Unable to connect to API (ECONNREFUSED)",
            "getaddrinfo EAI_AGAIN api.anthropic.com",
            "API Error: Connection error.",
            "stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)",
            "workspace routing discovery failed\n2026-12-30T00:38:13.429908Z ERROR rmcp: error sending request for url (https://chatgpt.com/backend-api/ps/mcp)",
        ] {
            assert!(offline(error), "{error}");
            assert_eq!(classify("claude", error), FailureClass::Transient, "{error}");
        }
        for error in [
            "You've hit your weekly limit",
            "API Error: 429 Too Many Requests (ETIMEDOUT)",
            "Invalid API key \u{b7} Please run /login",
            "Connection error: 403 Forbidden",
            "API Error: 529 Overloaded",
            "workspace routing discovery failed",
            "The build failed: 3 tests are red\nDetails:\ngetaddrinfo ENOTFOUND registry.npmjs.org",
        ] {
            assert!(!offline(error), "{error}");
        }
    }

    #[test]
    fn usage_limits_win_over_auth_and_transient() {
        assert_eq!(classify("codex", "You've hit your usage limit. Upgrade to pro for more capacity."), FailureClass::Limit);
        assert_eq!(classify("claude", "rate limit exceeded: too many requests"), FailureClass::Limit);
        assert_eq!(classify("antigravity", "RESOURCE_EXHAUSTED (code 429). Resets in 45m."), FailureClass::Limit);
    }

    #[test]
    fn anything_else_is_other() {
        assert_eq!(classify("claude", "prompt is too long: 342 tokens"), FailureClass::Other);
        assert_eq!(classify("codex", "Invalid tool input: missing file_path"), FailureClass::Other);
        assert_eq!(classify("codex", ""), FailureClass::Other);
    }

    #[test]
    fn login_commands_match_the_harness_sign_in_words() {
        assert_eq!(login_command("muse"), Some("muse login"));
        assert_eq!(login_command("claude"), Some("claude auth login"));
        assert_eq!(login_command("codex"), Some("codex login"));
        assert_eq!(login_command("glm"), None, "a key relay signs in through Settings, not a terminal");
        assert_eq!(login_command("kimi"), None);
    }
}
