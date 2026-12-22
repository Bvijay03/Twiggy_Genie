---
name: mcp-inspector-check
description: Use when any change is made to the MCP server, its tool definitions, schemas, or bearer-token authentication.
---

# MCP Inspector Check

## Goal

Verify the stateless MCP server after changes by listing all exposed tools and invoking each one with a test bearer token via MCP Inspector, then reporting any schema or authentication issues.

## Instructions

> **TODO:** `backend/mcp`, `backend/api`, the MCP server start command/endpoint, and `POST /api/eval/token` do not exist in the repository yet. Update the exact server command/URL, port, and token endpoint payload/response field once implemented.

1. Start the backend/MCP server (TODO: confirm exact start command, port, and MCP transport—stdio or Streamable HTTP URL—once `backend/mcp` exists).
2. Request a test bearer token from `POST /api/eval/token` (TODO: confirm base URL, required request body/headers, and JSON response field containing the token once `backend/api` exists).
3. Launch or invoke MCP Inspector against the running server:
   ```bash
   npx @modelcontextprotocol/inspector
   ```
   (TODO: confirm exact CLI flags or server target URL/command arguments for non-interactive or interactive inspection once `backend/mcp` is defined.)
4. List all registered MCP tools and inspect their names, descriptions, and JSON input schemas.
5. Call every exposed tool using the test bearer token from `POST /api/eval/token` with valid inputs (and confirm unauthenticated/invalid-token calls fail safely).
6. Report all schema issues (missing/wrong types, `user_id` exposed as input, undocumented fields) and auth issues (missing bearer enforcement, cross-user access, or raw stack traces instead of structured errors).

## Constraints

- **Bearer-token scoping:** Every tool call must derive `user_id` from the bearer token; fail the check if any tool accepts `user_id` as an input parameter.
- **Structured errors only:** Tool failures must return `{error_code, message, hint}` and never leak raw stack traces.
- **No guessed endpoints or fabricated results:** If `POST /api/eval/token` or the MCP server is not yet implemented or unreachable, report the gap directly.
