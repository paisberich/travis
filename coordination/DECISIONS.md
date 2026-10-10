TRYN — Architecture and Decision Log

Purpose

This file records important project decisions so that all agents follow the same approved direction.

Agents may propose decisions, but project-wide decisions must not be treated as approved until the project owner confirms them.

Decision Rules

Each significant decision should record:

* Decision ID
* Date
* Status: PROPOSED, APPROVED, REJECTED, or SUPERSEDED
* Context and problem
* Options considered
* Approved outcome
* Consequences and affected files
* Person or role approving the decision

Do not silently replace an approved decision. Record a new decision that supersedes it.

⸻

D-001 — GitHub as the Source of Truth

* Status: APPROVED
* Approver: Project owner
* Context: Multiple development tools need a common reference for code and coordination.
* Decision: The existing GitHub repository is the authoritative source for project files, commits, tasks, decisions, and handoffs.
* Consequences: Changes must be synchronized with GitHub using supported integrations. A tool’s local or internal project state must not be assumed to match the repository until verified.

D-002 — Asynchronous Coordination First

* Status: APPROVED
* Approver: Project owner
* Context: Replit, Bolt, and Lovable need a coordination workflow that can operate without a custom orchestrator at the beginning.
* Decision: Start with version-controlled coordination files and a documented handoff protocol.
* Consequences: This workflow provides shared records, not guaranteed automatic agent-to-agent communication. Automated dispatch and notifications require verified integrations or a coordinator service.

D-003 — Reusable Coordinator

* Status: APPROVED
* Approver: Project owner
* Context: The coordination system should support TRYN and future projects.
* Decision: Design the future coordinator as a project-independent component with configurable project settings, agent roles, task workflows, and isolated project state.
* Consequences: Do not hardcode TRYN-specific assumptions into the reusable coordination core. TRYN is the first pilot project.

D-004 — Initial Agent Responsibilities

* Status: APPROVED
* Approver: Project owner
* Decision:
    * Replit: backend implementation and backend testing.
    * Bolt: frontend implementation and integration.
    * Lovable: frontend review, usability checks, and targeted improvements.
* Consequences: Roles may change through a new approved decision. Actual tool capabilities must be verified before assigning automated work.

D-005 — Preserve Existing TRYN Work

* Status: APPROVED
* Approver: Project owner
* Context: The repository already contains frontend files and five separate development prompt files.
* Decision: Preserve the existing work. Do not rename, delete, or rewrite the five prompts as part of coordination setup.
* Consequences: Inspect the real prompt contents and repository state before defining implementation tasks or claiming completion.

D-006 — Trading Safety

* Status: APPROVED
* Approver: Project owner
* Context: TRYN is intended to support memecoin trading.
* Decision: Use simulated trading during development and validation. Live trading, wallet operations, and financial transactions require explicit authorization and appropriate safeguards.
* Consequences: Never expose private keys, seed phrases, or credentials in source control. Do not enable live execution merely because software tests pass.

⸻

Pending Decisions

Record unresolved architectural choices here before treating them as approved.

Examples:

* Backend hosting and deployment
* Market-data provider
* Model/API provider and usage limits
* Database and persistence
* Task dispatch and notification mechanism
* Automated testing and release process
* Free-tier limits and fallback behavior

No pending proposal should override an approved decision without explicit review.
