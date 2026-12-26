# CircadianRx review agent server

The server runs the review agent, keeps its memory and history, and serves the CircadianRx page. It is an educational prototype for one person on their own machine.

## Run it

Requires Node.js 22.13 or later. From this folder:

```sh
npm ci
npm start
```

Open <http://127.0.0.1:3001/>. The page selects the server agent by itself. Without credentials the agent uses its built-in planner.

To let Claude plan the reviews and read label photos, sign in or set a key, then restart:

```sh
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
```

After `ant auth login`, also set `AGENT_PROVIDER=claude`. With `ANTHROPIC_API_KEY` in the environment or in `.env`, no other setting is needed. `.env.example` lists every option and its default.

The default model, `claude-opus-5-6`, requires 30-day data retention. An organization with zero data retention can set `CLAUDE_MODEL=claude-opus-5-5`. Requests to models that support it opt in to Anthropic's server-side fallback, so a declined request can be answered by another Claude model.

## What happens in a review

1. The server gathers the question, list, sleep hours, recent turns, approved memories and related earlier reviews.
2. The planner (Claude or the built-in rules) returns a plan and tool calls.
3. The server validates and runs each call, records what it established as numbered evidence, and returns the results to the planner.
4. The planner continues, revises its plan, asks a question, or submits a review.
5. The server checks the review: every citation must exist, no required finding may be missing, and the wording may not direct treatment or claim safety. A rejected draft goes back for correction.

If Claude is unavailable, the built-in planner continues from the evidence already collected. If a review reaches a limit, the server lists the findings directly.

## Code map

| Path | Role |
| --- | --- |
| `src/app.js`, `src/server.js` | HTTP API, event stream, startup |
| `src/config.js`, `src/security.js`, `src/logger.js` | Settings, access control, logs without medication content |
| `src/agent/runner.js` | The agent loop, limits, waiting, cancellation, recovery |
| `src/agent/providers/` | Claude and the built-in planner, behind one interface |
| `src/agent/evidence.js`, `review.js` | Evidence record and review checks |
| `src/agent/prompt.js`, `intent.js` | Claude's instructions and the built-in question interpreter |
| `src/tools/catalog.js`, `registry.js` | Tool definitions; validation, approval, timeout and retry |
| `src/tools/session.js`, `schemas.js`, `src/modules/` | The original review tools and rules ([details](src/tools/README.md)) |
| `src/memory/` | Saved memories, earlier reviews, similarity search |
| `src/storage/database.js` | SQLite storage and metrics |

### Add a tool

Register it in `src/tools/catalog.js` with a `name`, `description`, `input_schema`, `effect` and `handler`.

- `effect: "read"` and `"external"` calls can run in parallel. External tools also name a `dependency`, which is paused after repeated failures.
- `effect: "write"` tools must define `approval`. Registration fails without it.
- To let reviews cite the result, add a collector in `src/agent/evidence.js`.

## API

All routes are under `/api`. Errors have the form `{ "error": "…" }`.

| Route | Purpose |
| --- | --- |
| `GET /health`, `GET /status` | Liveness; planner, sign-in state and photo support |
| `POST /session`, `DELETE /session` | Sign in with `{ token }` when `ACCESS_TOKEN` is set; sign out |
| `POST /runs` | Start a review: `{ question, medications, sleep, conversationId, image }`. Returns its ID |
| `GET /runs`, `GET /runs/:id`, `DELETE` on either | History |
| `GET /runs/:id/events` | Server-sent events. `Last-Event-ID` resumes |
| `POST /runs/:id/reply`, `/decision`, `/cancel` | Answer a question, approve or decline, stop |
| `POST /runs/:id/feedback`, `/report` | Rate a review; save it as Markdown |
| `/memories`, `/reports`, `/settings`, `/metrics` | Manage what the agent keeps and may do |

## Security and data

- The server listens on this computer only. A network address requires `ACCESS_TOKEN`, and needs an HTTPS proxy in front. Everyone with the token shares one history and memory.
- Requests from other sites and unknown host names are refused.
- The agent cannot save a memory, change the list or save a report during a review without approval. It has no shell, file or general web tool.
- Reviews, memories and reports are stored **unencrypted** in `data/`, readable only by the account that runs the server. Photos are not stored. History older than `HISTORY_DAYS` (90) is deleted at startup, and everything can be deleted under **Agent activity**.
- With Claude enabled, the question, list, sleep hours, recent turns, used memories and any photo go to Anthropic. Medication names go to RxNorm, and to openFDA when the agent reads a label. Both lookups can be turned off under **Agent activity**.

## Tests

```sh
npm test
```

The tests need no credentials or network. They run the real server, SDK client and database against controlled Claude, RxNorm and openFDA responses.
