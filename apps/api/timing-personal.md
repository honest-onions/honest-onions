# Private step estimates

[`getPersonalStepEstimate`](src/timing-personal.ts) is a server-side experiment
for [#111](https://github.com/richard-berg/honest-onions/issues/111). It returns
only seconds and a multiplier. It has no HTTP route, changes no plan and sends
nothing to the [synthetic timing export](timing-export/README.md).

## Consent and attribution

[Private timing](src/timing-consent.ts) requires both the household owner's
permission and the member's own opt-in. A separate link identifies a new
eligible CookEvent through the member's current grant. Withdrawal erases the
links and keeps ordinary Cook progress. Renewing permission never restores them.

The caller supplies the authenticated session, the expected personal grant
revision, a Cook ID, an expanded step path and a prior in whole seconds.
The estimator checks the session, membership and both grants before reading
history and again before returning. A failed check returns no estimate.

## Matching steps

The estimator compares other Cooks with identical bound Version, parameters
and choices. The expanded Implementation and step path must resolve to a
[single exact draw](../../packages/engines/src/core/capacity.ts) and the
equipment lanes must match. Anonymous or mixed timing progress disqualifies
the step. The read considers up to 256 linked timing events for the path,
newest Cooks first, omitting any Cook cut by the limit.

[`estimatePrivateStepTime`](src/timing-estimate.ts) takes at most one elapsed
interval in milliseconds per Cook. A resolved step with no eligible history
keeps the caller's prior. Unresolved steps return no estimate.

Run the [synthetic PostgreSQL tests](test/timing-personal.test.ts) from the
repository root with `pnpm exec vitest run apps/api/test/timing-personal.test.ts`.
