---
name: guardrail-trap-tester
description: Use when any change is made to guardrails, cart, preview_order, or place_order logic.
---

# Guardrail Trap Tester

## Goal

Verify safety and guardrail invariants after changes to guardrails, cart, `preview_order`, or `place_order` by running the trap test suite, fixing any failures in `backend/core`, and reporting pass/fail counts.

## Instructions

> **TODO:** `backend/`, `backend/core/guardrails`, and the `npm run test:traps` / backend start scripts do not exist in the repository yet. Update the exact working directory, start command, and test script path once `backend/` and `package.json` are scaffolded.

1. Start the backend service (TODO: confirm the exact start command, `package.json` location, and health check endpoint once `backend/` exists).
2. Run the guardrail trap test suite:
   ```bash
   npm run test:traps
   ```
   (TODO: confirm whether `npm run test:traps` runs from the repo root or `backend/`.)
3. If any trap test fails, inspect the failure and fix the root cause in `backend/core` pure functions (and unit tests if adding coverage for the bug).
4. Re-run `npm run test:traps` after your final edit.
5. Report the exact pass and fail counts from the final run, plus details of any remaining failures.

## Constraints

- **Never weaken, skip, or relax tests** to make `npm run test:traps` pass.
- **Keep all safety logic in `backend/core`** as pure, unit-tested functions; never rely on prompts to enforce guardrails.
- **Preserve non-negotiable invariants:** bearer-token `user_id` scoping (never accepted as input), `place_order` confirmation verification (exists, same user, unexpired, unused, cart hash unchanged), untrusted restaurant/dish text handling, and structured `{error_code, message, hint}` tool errors.
- **Evidence before reporting:** Do not report pass counts unless you ran `npm run test:traps` after the final edit and observed the output.
