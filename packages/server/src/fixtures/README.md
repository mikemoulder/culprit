# Fixtures

`sentry-issue-alert.json` was **built from Sentry's documentation, not captured from Sentry**.
No Sentry account was created or used. It follows the structure of the example payload on
[Issue Alert Webhooks](https://docs.sentry.io/organization/integrations/integration-platform/webhooks/issue-alerts/)
(read 2026-12-19): `action: "triggered"`, `data.event` with `url`, `web_url`, `issue_url`,
`issue_id`, `exception.values[].stacktrace.frames`, `request`, `tags`, `release`, and
`data.triggered_rule`. The values are changed to describe the Ember Goods demo incident (the
project slug `ember-goods` in `data.event.url`, the error, the release and the route).

What the docs say and the tests rely on (from
[Webhooks](https://docs.sentry.io/organization/integrations/integration-platform/webhooks/)):
the `Sentry-Hook-Resource` header is `event_alert` for issue alerts, and `Sentry-Hook-Signature`
is the HMAC-SHA256 hex digest of the raw request body keyed with the integration's Client Secret.

Not verified against a live Sentry: field presence beyond the documented example (the docs list
types only for `url`, `web_url`, `issue_url`, `issue_id` and `triggered_rule`), whether `release`
is set for your SDK setup, and the format of `Sentry-Hook-Timestamp` (undocumented, so unused).
