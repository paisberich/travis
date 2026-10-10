TRYN — Agent Handoff Log

Purpose

This file records asynchronous handoffs between development agents.

Every handoff must provide enough information for another agent to continue without relying on private chat history or assumptions.

Handoff Rules

1. Record a handoff whenever a task changes owner, reaches review, becomes blocked, or requires another agent’s action.
2. Reference the task ID from TASKS.md.
3. Describe observed facts separately from assumptions and recommendations.
4. List the exact files changed.
5. Report only tests and checks that were actually performed.
6. Never include credentials, private keys, seed phrases, or other secrets.
7. The receiving agent must acknowledge the handoff by updating the relevant task or creating a new handoff entry.
8. A handoff does not automatically trigger or notify another agent unless a supported integration is configured.

Handoff Template

Copy this template for each new handoff.

⸻

Handoff ID: HO-XXX

* Date: YYYY-MM-DD
* Task ID: COORD-XXX
* From: Agent name
* To: Agent name or project owner
* Status: OPEN / ACKNOWLEDGED / RESOLVED

Objective

Describe the task and the intended outcome.

Work Completed

List the actual changes completed.

Files Changed

List repository-relative paths.

Verification

* Checks or tests performed:
* Actual results:
* Checks not performed:

Current State

Describe the current implementation state and any known limitations.

Blockers

List unresolved problems, missing permissions, dependencies, or required decisions.

Write None if no blockers are known.

Required Next Action

State one specific action for the receiving agent.

Acceptance Criteria

List the conditions that must be met before the task can be considered complete.

Additional Context

Include relevant documentation or coordination-file references. Do not paste secrets or unnecessary chat history.

⸻

Open Handoffs

No handoffs have been formally recorded yet.

Do not infer that another agent has received or completed work unless that has been verified.

Resolution Rules

A handoff can be marked RESOLVED only when:

* The receiving agent has addressed the requested action.
* Relevant changes are recorded in GitHub.
* Verification results are documented.
* The associated task status is updated in TASKS.md.

If the work cannot proceed, keep the handoff open and record the blocker.

Conflict Handling

If the receiving agent finds conflicting changes or ambiguous instructions:

1. Stop edits to the affected files.
2. Document the conflict.
3. Refer to DECISIONS.md.
4. Request clarification from the project owner when necessary.
5. Resume only when ownership and scope are clear.
