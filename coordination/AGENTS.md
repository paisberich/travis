TRYN — Agent Registry

1. Purpose

This file defines the default responsibilities, boundaries, and collaboration rules for the AI development tools used in TRYN.

These roles describe intended responsibilities. They do not imply that an agent can be automatically invoked or controlled by another service.

2. Project Owner

The project owner:

* Approves project-wide architecture and scope changes.
* Resolves conflicts that agents cannot resolve safely.
* Approves security-sensitive changes and any transition to live trading.
* Controls access to secrets, wallet credentials, and external services.
* Reviews important changes before they are merged into the primary branch.

3. Replit Agent — Backend Owner

Primary responsibilities

* Implement backend services and API endpoints.
* Integrate market-data providers and other approved external services.
* Implement risk controls and simulated trading.
* Maintain backend configuration and automated tests.
* Diagnose runtime failures and report reproducible findings.

Boundaries

* Do not redesign the frontend without an approved task.
* Do not enable live trading without explicit project-owner authorization.
* Do not commit secrets or private wallet credentials.
* Do not modify files owned by another active task without coordination.

Required handoff

Report changed files, implemented behavior, tests executed, results, unresolved issues, and required environment variables by name only.

4. Bolt Agent — Frontend Implementation Owner

Primary responsibilities

* Implement and maintain frontend pages and interactions.
* Connect frontend components to documented backend APIs.
* Preserve the approved TRAVIS SCOTT visual design.
* Validate responsive behavior and interface states.
* Report missing endpoints and mismatches between frontend expectations and backend contracts.

Boundaries

* Do not replace the established design without approval.
* Do not invent backend responses and present them as live data.
* Do not expose credentials in client-side code.
* Do not modify backend contracts without documenting the required change.

Required handoff

Report changed files, UI behavior, API dependencies, verification performed, and known limitations.

5. Lovable Agent — Independent UI Reviewer

Primary responsibilities

* Review interface consistency, usability, and responsive behavior.
* Identify visual defects and accessibility issues.
* Review frontend integration against documented API contracts.
* Propose targeted improvements with clear rationale.
* Independently verify reported frontend fixes where possible.

Boundaries

* Prefer review and focused changes over broad rewrites.
* Do not overwrite another agent’s active changes.
* Do not merge conflicting changes without review.
* Do not claim that a defect is fixed without verification.

Required handoff

Report findings with severity, affected files or components, reproduction steps where relevant, and recommended fixes.

6. Task Ownership

1. Every active task must have one primary owner.
2. Other agents may review or contribute only within an explicitly defined scope.
3. Ownership must be recorded in TASKS.md.
4. Before editing shared files, check for pending changes and active work.
5. If ownership is unclear, pause and request clarification.

7. Shared File and Branch Rules

* GitHub is the authoritative project history.
* Use separate branches for substantial or potentially conflicting changes when supported.
* Review diffs before merging changes.
* Do not force-push or overwrite another agent’s commits.
* Keep changes focused on the assigned task.
* Record integration conflicts in HANDOFF.md.
* Update STATUS.md after significant completed work.

If a tool cannot support the required branch or review workflow, document the limitation and use the safest supported alternative.

8. Communication Protocol

Before work:

1. Read coordination/README.md.
2. Read coordination/TASKS.md.
3. Check coordination/DECISIONS.md, coordination/HANDOFF.md, and coordination/STATUS.md when available.
4. Confirm task ownership and acceptance criteria.

After work:

1. Summarize the implementation.
2. List changed files.
3. Record actual test results.
4. Document blockers and follow-up tasks.
5. Update the relevant coordination records.
6. Commit or submit changes using the repository workflow supported by the tool.

9. Security and Reliability

* Never publish secrets, API keys, wallet private keys, or seed phrases.
* Use approved environment-variable or secret-management features.
* Do not execute live financial transactions without explicit authorization.
* Prefer simulated trading for development and validation.
* Treat external data and generated code as untrusted until validated.
* Do not report tests, integrations, or commits as successful unless the result has been observed.

10. Automation Limitations

The registry is a shared specification, not an automation engine.

Automatic task dispatch, notifications, cross-agent messaging, and background execution require supported APIs, webhooks, scheduled jobs, or other verified integrations.

Until those capabilities are verified, agents must coordinate through repository files and the supported Git workflow.

11. Reuse Across Projects

These default roles may be reused in other projects.

For a new project, define project-specific responsibilities, repository permissions, technology constraints, and safety requirements without mixing project data or credentials.
