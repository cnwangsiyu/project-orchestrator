# Review rubric (for the reviewer's brief)

Use this rubric for every independent review the router requests. Mandatory review is ONLY explicit --review-class A|B|C|D plus --review-reason: A a version that reaches external users and cannot be rolled back within hours; B login/auth/permission/signing logic; C irreversible data operations or billing/quota accounting; D a named adversarial review. High stakes, installation and fallback authorship alone do not qualify.

Dispatch only for explicit `--review-class A|B|C|D` with `--review-reason`, or an explicit user
request cited by `--user-requested-review REF`. Pass the same `--review-scope FEATURE` on every
review and fix for that feature, regardless of the task name.

## Acceptance and brief

Run the business scenario on the real target before review. If a step fails, first distinguish
install, permissions, device state or network from source. Fix the environment and rerun without
opening a code review for it. Re-accept the artifact after a source fix before requesting a re-check.
The brief pins a frozen source commit and diff base with no concurrent writer, and includes:

```text
Task type: review
Review scope: <stable feature key>
Accepted artifact: <same value as --artifact-ref>
Acceptance: PASS
Acceptance target: <real device, PPE or test runner>
Acceptance steps: <exact business actions and expected readback>
Acceptance evidence: <receipt with the observed result>
Shipped path: <live production code path; distinguish flag-off paths>
Load path: <how the real host loads the artifact>
Feature base: <full Git SHA; for code>
First accepted source: <full Git SHA; for code; keep across fixes>
Blocking findings to re-check: <prior blocker IDs and failure steps; second pass only>
```

## Instructions for the reviewer

Review the frozen diff on the accepted build. Read surrounding code to establish a concrete path;
stop if the checkout moves. Block only a P0/P1 that demonstrably hits the shipped business
scenario (wrong result, crash/hang/leak, data loss, security/privacy, user-visible performance,
or broken build, release, ABI or backward compatibility). For every blocker write:

```text
### P1: <concrete failure>
Scenario: <user action or test step on the shipped path, and its bad outcome>
Evidence: <file:line with the causal path, or a repro on the accepted target>
Smallest fix: <only the change needed for the scenario>
```

A theoretical path, P2, SHOULD or NIT is not a blocker. Omit style and speculative refactors;
put worthwhile notes on a backlog line, not in this change. For startup changes, use the packaged
entry and record hanging-init/cleanup behavior when the business path reaches it. For storage
changes, verify restart behavior around durable writes when that is part of the scenario. Name
commands, observations and anything untested; green generic suites alone do not prove the path.

Write `Verdict: MERGE`, `Verdict: MERGE-WITH-NOTES` or `Verdict: BLOCK` in the report after its
required `DONE`/`BLOCKED` header. BLOCK requires at least one P0/P1 with both fields above;
otherwise the launcher records MERGE-WITH-NOTES and notifies the owner. End the final message
with `REVIEW-RESULT: blocking` or `REVIEW-RESULT: none`. A missing verdict/marker is UNKNOWN.

## Rounds and fixes

- Use the existing independent reviewer set for classified adversarial/review-high/release work;
  keep both seats on the same accepted artifact and distinct families. Adversarial uses two
  non-GPT families. Reconcile the valid blocking findings before landing.
- Address only the blocking scenarios with the smallest source patch. After acceptance, the
  second pass re-checks those blockers only. Do not turn a newly found issue into a third pass:
  land or cut scope. Only a fresh explicit user request can allow another pass.
- Stop when base-to-candidate non-test source additions exceed the first accepted patch by more
  than 50% **or** 150 lines. Keep the first baseline; simplify or cut scope and re-accept.
- Batch related small changes. Notes/P2/NIT never justify a fix or another pass. Docs/rule-text-only
  fixes use owner diff verification. Flagged code still needs real ON/OFF acceptance where applicable.

Release impact means class A only: a version reaches external users and cannot be rolled back within hours. Reading/writing local or user data is not release; real irreversible data operations are class C. Personal/family apps, internal demos and PPE/test packages, or features that only read existing data are not release.
