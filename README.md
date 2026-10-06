# TRYN Prompt Pack

These files define the five controlled engineering phases for TRYN.

Execution rule:
1. One agent at a time.
2. Agent reads the current repository first.
3. Agent reads the relevant prompt completely.
4. Agent implements only that phase.
5. Run tests and inspect the diff.
6. Commit and push to GitHub before switching agents.
7. The next agent starts from the latest GitHub commit.

GitHub is the source of truth.

TRAVIS SCOTT is the user-facing product identity.
TRYN is the technical/backend system.

Live trading remains disabled until explicitly and separately authorized.
