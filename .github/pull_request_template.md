<!--
Title: `type(scope): summary`, written as an order ("add", not "added") and
clear without the description.

Keep every section. Tick a box only after checking it. If an item does not
apply, tick it and add the reason.
-->

## Summary

<!--
What changes and why, for a reader who has not seen the diff: the problem, the
resulting behavior, why this approach, and its shortcomings.
-->

## Acceptance criteria

<!--
Copy the criteria from the issue. After each one, name the file that meets it.
Without an issue, write the criteria yourself.
-->

- [ ] Criterion → `path/to/file`

## Evidence

<!--
Required for every pull request. Show how you know each claim above is true: a
test, a command or a CI run, and its result. For a fix, show the failure before
and the pass after. Name the environment if it differs from the pinned
toolchain.
-->

| Claim | Check | Result |
| ----- | ----- | ------ |
|       |       |        |

Not run or failing:

<!-- List each check and the reason, or write "nothing". -->

## Checklist

- [ ] This is one self-contained change, with its tests and documentation.
- [ ] Every claim in this description has evidence, and every check that failed
      or was not run is listed.
- [ ] Experimental browser behavior is backed by a real pinned-Chromium contract
      test.
- [ ] A public API change has tests, API documentation and a usage example where
      the behavior is not obvious.
- [ ] Capability, compatibility and limitation claims match demonstrated
      behavior.
- [ ] Listeners are armed before triggers; no sleeps or `waitForTimeout`.
- [ ] Existing test names and fixtures are preserved.
- [ ] `CHANGELOG.md` describes any change that users can notice.
- [ ] No generated output, diagnostic reports or private email addresses are
      committed.
- [ ] CI is green on the last commit: `pnpm validate` and
      `pnpm blazor:validate`.

## Not in this pull request

<!-- Related work left out and known defects, or "nothing". -->

Closes #
