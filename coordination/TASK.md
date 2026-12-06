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

CI-001 — Establish a reproducible GitHub Actions CI baseline

* Status: DONE
* Owner: Buffy (Freebuff agent)
* Description: Add a CI workflow that installs from the lockfile and runs the existing test suite for pushes and pull requests, verify the suite needs no real credentials or external services, and address only demonstrable findings.
* Acceptance criteria:
    * [x]	`.github/workflows/ci.yml` runs `npm ci` and `npm test` on push, pull request and manual dispatch.
    * [x]	Node.js 22 (minimum supported) and 24 are covered; no repository secret is required.
    * [x]	`npm ci` and the full suite were executed locally and the results recorded.
    * [x]	Vulnerable dependencies were identified, patched only within existing semver ranges, and re-audited.
    * [ ]	The workflow has produced a green run on GitHub Actions (pending a push or pull request).
* Verification: npm ci exit 0; npm test 486/486 passed after adding the missing `docs/security.md`; npm audit 0 vulnerabilities after patching body-parser to 2.4.0 and qs to 6.17.1. See coordination/HANDOFF.md HO-015.
* Notes: The baseline commit 7daf5fc failed one documentation test because `docs/security.md` did not exist; the file was added without changing application code. The first remote CI run remains unverified.

SEC-001 — Security remediation batch 1 (SEC-01 to SEC-04)

* Status: DONE — pending owner review; Batch 2 not started
* Owner: Buffy (Freebuff agent)
* Branch: `fix/security-batch-1`, based on `98e88f52b7cd5732d50f834dae9514a150e6fc28` (`main`).
* Description: Bound unauthorized-request audit persistence, add wallet caching/coalescing, replace the global login lockout with per-source throttling, and apply one bounded throttle to expensive reads.
* Acceptance criteria:
    * [x]	Unauthorized or malformed requests cannot create unbounded journal rows; suppressed events are reported in aggregate.
    * [x]	Concurrent wallet reads coalesce, cached values keep their retrieval time and are marked cached, and no stale balance is served as fresh.
    * [x]	Login failures are per source; a spoofed forwarding header cannot rotate the bucket without explicit proxy trust; CSRF is preserved.
    * [x]	Expensive reads share one bounded throttle with documented configuration; health/readiness and internal calls are not throttled.
    * [x]	Deterministic regression tests added; full suite and audit run.
* Verification: `npm test` 506/506 passed (exit 0); `npm audit` 0 vulnerabilities; `git diff --check` clean. See coordination/HANDOFF.md HO-016.
* Notes: per-process state only; no code or configuration change enables live trading, signing, broadcasting or execution routes.

SEC-002 — Batch 1 final hardening micro-batch

* Status: DONE — pending owner review; Batch 2 not started
* Owner: Buffy (Freebuff agent)
* Branch: `fix/security-batch-1`, based on `7e61bb47d52aed1f994dba9e2351d8141f3ca2b9`.
* Description: Flush the bounded audit aggregate on graceful shutdown; make login eviction preserve blocked buckets where possible; add trusted-proxy and expensive-read route coverage tests.
* Acceptance criteria:
    * [x]	Audit flush runs before SQLite closes, is idempotent, never blocks shutdown, and cannot double-count after rollover.
    * [x]	Login eviction does not reset a blocked bucket while unblocked buckets exist; all-blocked fallback is documented and tested.
    * [x]	Tests cover trust proxy 0/1/2, header-chain mismatch, candidates/snapshots/reconciliation and HEAD/slash/case variants.
    * [x]	No health/readiness policy change, no global login lockout, no LIVE/signing/broadcast surface.
* Verification: `npm test` 520/520 passed (exit 0); `npm audit` 0 vulnerabilities; `git diff --check` clean; GitHub Actions run `47718699383` success on Node 22 and 24. See coordination/HANDOFF.md HO-017.

⸻

TRYN Development Tasks

The existing five TRYN development prompts remain separate and unchanged.

Before converting them into implementation tasks, inspect their actual contents and record the dependencies, acceptance criteria, and current completion status.

Do not assume a prompt has been completed merely because it exists in the repository.

Current Priority

Complete COORD-002 through COORD-006, verify the real GitHub integrations, and then finalize the reusable coordinator design.

Do not enable live trading as part of coordination setup.
