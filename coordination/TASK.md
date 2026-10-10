TRYN — Task Registry

Purpose

This file is the shared registry for development tasks.

GitHub is the source of truth. Agents must read the current version before starting work and update it when their task status changes.

Status Definitions

* BACKLOG: identified but not ready to start
* READY: requirements and dependencies are clear
* IN_PROGRESS: an agent is actively working on the task
* REVIEW: implementation is awaiting verification
* DONE: acceptance criteria have been met and verification results are documented
* BLOCKED: work cannot proceed without an external decision, dependency, or missing capability

Task Rules

1. Every task must have a unique ID.
2. Every active task must have one clearly assigned owner.
3. Agents must not independently claim the same task.
4. Dependencies must be completed or explicitly resolved before dependent tasks begin.
5. A task can enter DONE only when its acceptance criteria and verification results are recorded.
6. If an agent cannot perform a task because a tool or integration is unavailable, it must report the limitation instead of claiming completion.
7. Update this registry through a reviewed commit or pull request whenever possible.
8. Do not expose secrets, private keys, wallet seed phrases, or credentials in task descriptions.

⸻

Active Tasks

COORD-001 — Establish the coordination protocol

* Status: DONE
* Owner: Project owner
* Description: Create the initial shared coordination rules.
* Acceptance criteria:
    * [x]	coordination/README.md exists.
    * [ ]	The remaining coordination files are created.
* Verification: The project owner committed the initial protocol file.
* Notes: Continue establishing the coordination file structure.

COORD-002 — Define agent responsibilities

* Status: READY
* Owner: Project owner
* Description: Document the default roles and boundaries for Replit, Bolt, and Lovable.
* Dependencies: COORD-001
* Acceptance criteria:
    * [ ]	coordination/AGENTS.md exists.
    * [ ]	Each agent has a defined responsibility.
    * [ ]	Shared-file ownership and conflict rules are documented.
* Verification: Pending.

COORD-003 — Establish decision tracking

* Status: BACKLOG
* Owner: Unassigned
* Description: Create a durable record of approved technical decisions.
* Dependencies: COORD-001
* Acceptance criteria:
    * [ ]	coordination/DECISIONS.md exists.
    * [ ]	Decisions include context, options, outcome, and date.
* Verification: Pending.

COORD-004 — Establish asynchronous handoffs

* Status: BACKLOG
* Owner: Unassigned
* Description: Define how agents report completed work, blockers, and next actions.
* Dependencies: COORD-001
* Acceptance criteria:
    * [ ]	coordination/HANDOFF.md exists.
    * [ ]	A consistent handoff template is documented.
* Verification: Pending.

COORD-005 — Establish project status tracking

* Status: BACKLOG
* Owner: Unassigned
* Description: Create a shared summary of project health, current work, and blockers.
* Dependencies: COORD-001
* Acceptance criteria:
    * [ ]	coordination/STATUS.md exists.
    * [ ]	Current milestone, active tasks, blockers, and next actions are recorded.
* Verification: Pending.

COORD-006 — Verify tool and repository integrations

* Status: BACKLOG
* Owner: Unassigned
* Description: Determine which GitHub operations are supported by each development environment.
* Dependencies: COORD-002
* Acceptance criteria:
    * [ ]	Replit GitHub access is verified.
    * [ ]	Bolt GitHub access is verified.
    * [ ]	Lovable GitHub access is verified.
    * [ ]	Branch, commit, and synchronization behavior is documented.
    * [ ]	Unsupported automation is clearly identified.
* Verification: Pending.

COORD-007 — Design the reusable coordinator

* Status: BACKLOG
* Owner: Unassigned
* Description: Define a reusable coordinator that can assign tasks, track progress, validate outputs, and manage agent handoffs.
* Dependencies: COORD-002, COORD-003, COORD-004, COORD-005, COORD-006
* Acceptance criteria:
    * [ ]	Architecture is documented.
    * [ ]	Supported agent interfaces are identified.
    * [ ]	Free-tier and usage constraints are documented.
    * [ ]	Human approval and safety controls are defined.
* Verification: Pending.

⸻

TRYN Development Tasks

The existing five TRYN development prompts remain separate and unchanged.

Before converting them into implementation tasks, inspect their actual contents and record the dependencies, acceptance criteria, and current completion status.

Do not assume a prompt has been completed merely because it exists in the repository.

Current Priority

Complete COORD-002 through COORD-006, verify the real GitHub integrations, and then finalize the reusable coordinator design.

Do not enable live trading as part of coordination setup.
