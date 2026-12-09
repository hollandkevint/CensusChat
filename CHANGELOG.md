# Changelog

All notable changes to CensusChat will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed
- The query route no longer answers a different question than the one asked. It used to replace missing or rejected model SQL with a generic county lookup (built by string interpolation) and patch table names with regex. It now returns `422 CANNOT_ANSWER_AS_ASKED` with `how_to_fix` suggestions and runs nothing.
- The healthcare analytics module no longer returns hardcoded Miami-Dade, Broward and Palm Beach rows for any query.
- Removed the unused mock-data fallback strategy from `fallbackService`.
- Medicare, health and facility questions no longer take a separate healthcare-analytics shortcut. That path answered with no receipt, ran even when the model produced no SQL, and assumed Florida when no place was named. Every answer now goes through the validated SQL path.
- The one SQL repair is skipped when half the time budget is already used, so a slow request refuses instead of starting a second model call it cannot finish.

### Added
- Every successful answer carries `metadata.receipt`: the SQL that ran, the tables, the data vintage (null when unstamped), the row count, and caveats such as "65+ is not Medicare enrollment". The chat shows it under "How this was computed".
- A tripwire test fails if hardcoded county rows or string-built SQL return to the serving path.
- Acceptance gate (`backend/src/evals/acceptance.ts`): a weighted pass bar (critical 4x, high 2x, medium 1x, low 0.5x) plus a list of critical errors that fail a run on their own, never averaged away. `npm run eval:gate` replays the golden set offline through the real route and runs in CI. `npm run eval` grades live runs the same way.
- Golden set: two refusal cases (weather, plan enrollment) and a held-out split that is never used for tuning (`npm run eval -- --split=heldout`).
- One bounded repair: when the validator rejects the model's SQL, the model sees the exact validator errors and gets one more try. A second rejection still refuses. The receipt records `attempts` (1 or 2), and the trace sums the tokens of both calls.
- Ambiguous questions get `422 NEEDS_CLARIFICATION` with two or three concrete readings to pick from, in place of a guess. The SQL prompt now tells the model to return no SQL when the data cannot answer, not "the closest honest query".
- Healthcare measure registry (`backend/src/measures/healthcareMeasures.ts`): "Medicare eligible", "Medicare Advantage market", senior care, pediatric, uninsured seniors and vulnerable-population indicators are each defined once. The SQL prompt is generated from it, answer receipts cite the measures used with their caveats, and tests check every column against the validator allowlist.
- Per-query trace (`backend/src/utils/queryTrace.ts`): every `/queries` request appends one JSON line to `logs/query-trace.jsonl` with the outcome, latency, model tokens (including cache reads and writes), estimated cost, executed SQL, row count, vintage and measures. Responses carry `metadata.traceId`. Cost is null, not guessed, for a model with no price entry. `npm run trace:report` prints the outcome mix, p50/p95 latency and median cost per query. Set `QUERY_TRACE=off` to disable.

### Changed
- The SQL prompt no longer claims that 65+ counts are "actual counts, NOT estimates" of Medicare eligibility. Receipts now say 65+ is a proxy, not an enrollment count.

## [0.3.0] - 2026-12-08

Brings CensusChat in line with Anthropic's published engineering guidance on tools, structured output, evals, and agent containment.

### Changed
- Upgraded `@anthropic-ai/sdk` from 0.64 to 1.18 (API version `2026-10-21`).
- All Claude calls use one model setting, `CLAUDE_MODEL`, defaulting to `claude-opus-5-5`. Replaces three hardcoded Sonnet 4 / 4.5 IDs.
- Query analysis, follow-ups, the eval judge, and the agent helpers use structured outputs (`output_config.format` with Zod) instead of asking for JSON and scraping it with regex.
- Removed `temperature` from every request. The current API rejects it.
- The SQL system prompt is a stable, cached prefix (`cache_control`), with no per-request values in it.
- User text enters prompts inside `<user_query>` tags and is treated as data, not instructions.
- MCP tool descriptions now say when to use each tool, its limits, and an example. Every tool carries read-only annotations.
- The eval judge has its own rubric, writes its reasoning before the score, and leaves a case unscored when it cannot run, instead of scoring it 0.5.

### Fixed
- **The query route no longer returns invented data.** When the database fails, the API returns `503 DATA_UNAVAILABLE`. Before, it returned five hardcoded counties labeled as a successful result.
- Rejected SQL now returns `400 VALIDATION_ERROR`. Before, the mock-data fallback swallowed it.
- With `USE_AGENT_SDK=true`, standard queries no longer go to `AgentService`, which asked the model for rows without giving it data access. Comparisons still use the Agent SDK, which reads data only through MCP tools.
- Responses and exports no longer carry placeholder statistics (`confidenceLevel: 0.95`, `marginOfError: 2.3`). The fields are optional and only appear when real data backs them.

### Security
- The Agent SDK runs with no built-in file, shell, or web tools (`tools: []`) and `permissionMode: "dontAsk"`, so it can only call the allowlisted CensusChat MCP tools. Before, it ran with `acceptEdits`.
- Claude refusals and truncated outputs raise errors instead of returning partial results. Supported models use the server-side refusal fallback.
- MCP validation errors include a `how_to_fix` hint with a valid example query.

## Earlier unversioned changes (October 2025)

### Added
- True Model Context Protocol (MCP) implementation with SQL validation layer
- SQL security policies with table/column allowlists and row limits
- SQL injection protection (SELECT-only, dangerous pattern blocking)
- Comprehensive audit logging to `/backend/logs/sql-audit.log`
- MCP server with JSON-RPC 2.0 protocol using `@modelcontextprotocol/sdk`
- MCP client for backend with three tools: `get_information_schema`, `validate_sql_query`, `execute_query`
- State abbreviation mapper for natural language preprocessing (CA → California)
- Production data validation with 58 California counties and 47 counties >1M population

### Changed
- Query route now uses MCP validation before DuckDB execution
- SQL parser uses PostgreSQL dialect (DuckDB-compatible)
- Frontend port changed from 3000 to 3002
- Query flow: Frontend → Anthropic → MCP Validator → DuckDB → Results

### Security
- **CRITICAL**: SQL injection protection via validation layer
- Table allowlist: `county_data` only
- Column validation against defined schema
- Row limit enforcement: 1,000 rows maximum
- Blocked patterns: DROP, DELETE, UPDATE, ALTER, comments, multi-statements
- Audit trail: All queries logged with validation status and timestamps

### Documentation
- Added `/docs/MCP_IMPLEMENTATION_SUMMARY.md` - Complete implementation guide
- Updated `/docs/MVP_STATUS.md` - Added October 1, 2025 MCP implementation section
- Updated `/README.md` - Added security features and MCP protocol details
- Updated `/QUICK_START.md` - Updated port numbers and validation information

### Fixed
- SQL parser column extraction for complex AST structures
- SQL parser dialect from 'duckdb' to 'postgresql' for compatibility
- State abbreviation preprocessing in query routes

## [0.2.0] - 2025-09-30

### Added
- Epic 2 Complete: Production DuckDB + MCP integration
- Connection pooling for DuckDB with healthcare-specific settings
- Circuit breakers and timeout enforcement (5 seconds)
- Healthcare analytics module with federated data sources
- MCP monitoring and health checks
- State name mapper (TX → Texas, CA → California)
- Comprehensive test coverage (82%+)

### Changed
- Backend now uses DuckDB connection pool instead of dynamic imports
- Frontend moved from mock data to production data integration
- Query timeout increased from 2 seconds to 5 seconds for MCP validation

## [0.1.0] - 2025-09-15

### Added
- Initial CensusChat MVP architecture
- Next.js 15 + React 19 frontend
- Node.js 20 + TypeScript + Express backend
- PostgreSQL + Redis + DuckDB infrastructure
- ChatInterface component for natural language queries
- Census API integration layer
- Docker-based testing environment
- Foundation mock data (8 counties)

### Documentation
- User personas and journey mapping
- Feature prioritization framework
- Success metrics and KPIs
- Technical architecture documentation
- Testing infrastructure guide
