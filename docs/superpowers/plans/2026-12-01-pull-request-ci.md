# Pull Request CI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run backend/frontend tests and builds on GitHub and prevent main merges when CI fails.
**Architecture:** Independent read-only CI workflows, disposable backend PostgreSQL, existing npm scripts, and GitHub required checks. Existing deploy stays unchanged.
**Tech Stack:** GitHub Actions, Node 22/npm, PostgreSQL 16, NestJS/Prisma/Jest, Vite/node:test.
**Spec:** `docs/superpowers/specs/2026-12-01-pull-request-ci-design.md`

## Global Constraints

- Required checks exactly `Backend CI` and `Frontend CI`; target default branch `main`.
- Preserve `.github/workflows/deploy.yml` and existing branch protections.
- Never use application DB or production/provider secrets for CI proof.
- Enable AI, SYNC and USAGE PostgreSQL test suites; test DB ends with `_test`.
- No auto-merge/deploy, no lint-rule changes, no test-failure suppression.

## Review Focus

- PRs from forks must run without privileged secrets or write permissions.
- Required checks must always be produced; no path filters or conditional job skips.
- Test/build failure must fail the required job; cancellation cannot count as success.
- PostgreSQL suites must actually run, not silently skip due missing environment.
- Existing deploy and protections must retain their behavior.

### Task 1: Backend CI

**Files:** create `.github/workflows/ci.yml`; documentation in this plan/spec.
**Interface:** emits required job `Backend CI` using all three test DB environment variables.
- [x] Add independent workflow with Node22/npm cache, PostgreSQL16 health check and read-only token.
- [x] Run clean install, migration, all tests with DB variables, and production build in isolated validation files.
- [x] Validate YAML and confirm existing deploy is unchanged; commit backend CI.

### Task 2: Frontend CI

**Files:** create frontend `.github/workflows/ci.yml` and a short CI setup document.
**Interface:** emits required job `Frontend CI`, without application secrets.
- [x] Add Node22/npm cache workflow running existing test/build scripts.
- [x] Validate clean install, tests/build and workflow YAML; commit frontend CI.

### Task 3: GitHub enforcement and final verification

**Interface:** requires the exact job names produced by Tasks1/2 on main.
- [x] Fresh review both CI diffs against this spec; address important findings.
- [x] Push feature changes, observe actual CI runs and inspect failures if any.
- [x] Configure/preserve branch protection on both main branches and require their CI jobs.
- [x] Verify remote run conclusions and saved protection; document blockers precisely.
- [x] Cleanup only owned temporary files/container; report commits, checks and enforcement state.
