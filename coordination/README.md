TRYN — Multi-Agent Coordination Protocol

1. Purpose

This directory defines the shared coordination protocol for AI-assisted development of TRYN.

GitHub is the single source of truth for project files, tasks, decisions, status updates, and handoffs.

The protocol must remain reusable across future projects. Project-specific information belongs in project configuration and must not be hardcoded into the coordination rules.

2. Participating Agents

Replit Agent

Primary responsibility:

* Backend implementation
* API endpoints and service integration
* Runtime configuration
* Backend tests and debugging

Bolt Agent

Primary responsibility:

* Frontend implementation and integration
* UI behavior and API connectivity
* Frontend validation

Lovable Agent

Primary responsibility:

* UI review and improvement proposals
* Usability and consistency checks
* Independent review of implementation results

These roles are initial defaults. Responsibilities may be reassigned through an explicit decision recorded in DECISIONS.md.

3. Coordination Rules

1. Read this protocol before starting an assigned task.
2. Read the relevant task and current project status.
3. Work only within the scope of the assigned task.
4. Inspect existing files before creating, replacing, or deleting files.
5. Do not overwrite another agent’s work without an explicit agreement.
6. Do not mark a task complete without reporting the changes and verification performed.
7. Record important technical decisions in DECISIONS.md.
8. Record completed work, blockers, and required next steps in HANDOFF.md.
9. Update STATUS.md after significant progress.
10. Use Git commits and pull requests where supported. Review changes before merging them into the shared branch.
11. Never commit passwords, API keys, private keys, seed phrases, or other secrets.
12. Never execute live trades or transfer funds without explicit authorization and appropriate safety controls.

4. Task Lifecycle

Tasks should follow this lifecycle:

BACKLOG -> READY -> IN_PROGRESS -> REVIEW -> DONE

A task may instead enter BLOCKED if progress depends on missing information, permissions, integrations, or another task.

Each task must identify:

* Unique task ID
* Objective
* Assigned agent
* Relevant files
* Dependencies
* Acceptance criteria
* Verification results
* Handoff notes

Only one agent should own a particular task at a time unless parallel work has been explicitly agreed upon.

5. Asynchronous Communication

Agents communicate through version-controlled coordination files rather than relying on shared chat history.

Before beginning work, an agent must check:

* TASKS.md
* AGENTS.md
* DECISIONS.md
* HANDOFF.md
* STATUS.md

After completing work, the agent must record:

* What changed
* Files affected
* Tests or checks performed
* Outstanding issues
* The next recommended action

A file update does not automatically notify or start another agent. Automatic notifications, task assignment, and agent execution require compatible integrations or a separate coordinator service.

6. Conflict Resolution

If two agents propose incompatible changes:

1. Stop work on the conflicting files.
2. Document both proposals and their consequences.
3. Record the conflict in HANDOFF.md.
4. Request a decision from the project owner or designated reviewer.
5. Record the approved resolution in DECISIONS.md.

Do not silently discard another agent’s changes.

7. Security and Trading Safety

* Use environment variables or a supported secrets manager for credentials.
* Keep private wallet keys and seed phrases out of source control.
* Use simulated trading during initial development and validation.
* Validate market data, transaction parameters, and risk limits.
* Require explicit authorization before enabling live trading.
* Never claim that a test passed unless it was actually executed and its result was observed.

8. Reusability

This protocol is project-independent.

For another project, create a separate project configuration defining:

* Project name and objectives
* Repository and primary branch
* Agent roles
* Technology stack
* Task-specific verification requirements
* Project-specific safety restrictions

Do not mix tasks, credentials, decisions, or status records across projects.

9. Current Status

This protocol defines the intended collaboration workflow. It does not itself provide automated agent execution.

The next implementation step is to create and populate:

* TASKS.md
* AGENTS.md
* DECISIONS.md
* HANDOFF.md
* STATUS.md

After these files exist, configure each development environment to access the repository and verify its supported Git integration before enabling parallel work.
