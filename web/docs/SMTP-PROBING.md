# SMTP verification opt-in and hiring opener safety

## SMTP probing

`DAZL_SMTP_PROBE_ENABLED` defaults OFF. Only the exact value `1` enables SMTP verification. An unset, empty, `0`, `false`, `true`, whitespace-padded or other value leaves verification off. Set it in the server's environment and restart/redeploy to change the setting. Do not opt in for a discovery benchmark or a no-probe deployment.

The gate covers automatic readiness `mailCheck` calls, including injected verification dependencies, and direct `smtpVerify` calls. A configured but unprobed relay returns `ok:true, skipped:smtp_probe_disabled, port:<configured port>`; this means configuration was accepted, not that SMTP connectivity or delivery was verified. No `verified_s_ago` is reported. Missing/malformed settings and port25 remain refused by their existing checks. Turning probing off does not disable intentional system-mail delivery or the separate Gmail sending integration.

In this AWS source tree, `lib/ops/launch-checks.ts` is the SMTP verifier; public-address discovery uses site/MX evidence rather than a recipient SMTP mailbox verifier. A relay verification must never be treated as evidence that a lead's mailbox is deliverable. This repair does not label skipped probes or MX-only results as verified recipient mailboxes.

Tests use only a healthy loopback SMTP server: off means zero accepted connections across both boundaries, while exact opt-in proves the same server can accept a verification connection. Neither mode issues a recipient mail transaction. Existing timeout, single-flight cache and failure controls run with explicit test-only opt-in.

## Hiring opener

A machine-supported job title becomes a complete posting sentence, for example: "I saw your job posting for Staff Accountant/ Senior Staff Accountant, dated November23,2026." A verified page date is a posting date, not a claim that the job is still open. Unknown/unverified dates are omitted, and unverified/human-only excerpts retain neutral copy. A company sharing the title's first word is not sufficient to classify a title as a sentence. Recruitment prose that is not a role fragment is not forced into a role slot.

Deployment does not silently rewrite saved or approved email bodies. The reported old test draft was stored before this composer version; only the owner's explicitly identified unapproved sample may be refreshed through the normal edit path, with approval kept clear and without sending. Preserve approved words and their approval hashes for all other messages. No actual mail is necessary to verify the copy fix.
