# CircadianRx agent: implementation report

CircadianRx is still an educational prototype that checks a person's medication list against a small demonstration dataset, compares it with their sleep routine, and prepares questions for a pharmacist. This work gave it a real agent behind those checks. It does not diagnose or choose treatment.

## 1. What existed, and the gaps

| Area | Before | Gap addressed |
| --- | --- | --- |
| Intelligence | A browser word-matching planner, or a local Ollama model that chose from three checks | No reasoning over results, no conversation context |
| Tools | Seven documented backend tool schemas with an executor | Nothing called them outside tests |
| Planning and feedback | One pass of fixed checks | No plan, retries, recovery or verification |
| Memory | None. Refreshing the page lost everything | Conversation, long-term and past-review memory |
| Input | Typed text | Label photos, questions back to the user |
| Security | Local use, HTML escaping | Access control, limits, approvals, injection defenses |
| Server | A health check | The agent API, history, streaming |
| Monitoring | None | Tool, time, token, cost and rating records |

The medication, interaction, timing and conflict rules were sound and are reused. The two original page modes still work without the server.

## 2. Plan and priorities

1. Agent loop on the existing tools, with evidence checks and an offline planner.
2. Storage, memory and history.
3. API, access control and streaming.
4. Page integration and an activity view.
5. Tests and documentation.

## 3. What was added

| Area | Implementation |
| --- | --- |
| Reasoning | Claude plans and adapts through tool calls. A rule-based planner with the same interface runs without credentials and takes over mid-review if Claude fails |
| Memory | Recent turns; approved preferences and facts; lessons from the user's own feedback notes; recall of earlier reviews by similarity |
| Planning | A visible plan the agent revises, dependent and parallel steps, limits on steps, calls, tokens and time |
| Tools | The original seven, plus drug label sections from openFDA, recall, remember, add list entries, save report |
| Input | Text and label photos (photos need Claude). The agent can ask a question and wait |
| Feedback loop | Each result is recorded as evidence. A review that cites unknown evidence, omits a required finding, directs treatment or claims safety is sent back. After three rejections the findings are listed directly |
| Adaptation | Saved lessons apply to later reviews. Repeated service or drafting failures become notes for the next run. No model is trained |
| Safety | Approval for every write the agent proposes, optional access token, site checks, rate limits, input limits, content security policy, logs without medication content |
| Interface | Live progress, plan, checks, questions, approvals, sources, ratings, history, memory and permission controls |
| Monitoring | Success rate, working time, tool failures, tokens, estimated cost and ratings under **Agent activity** |

One existing bug was fixed in both the backend and the page: "9:00 pm" was read as 09:00, and "evening at 21:30" as 20:00.

## 4. Technologies and dependencies

- One new package: `@anthropic-ai/sdk`.
- SQLite comes from Node.js, so the minimum version rises from 18 to **22.13**.
- Optional: Ollama for local embeddings. Otherwise memory search uses local text vectors.

## 5. Architecture

```
page (server-agent.js) ── HTTP + event stream ── app.js (access, validation)
                                                   │
                                              agent/runner.js ── providers: Claude | built-in planner
                                               │     │     │
                              tools/registry.js   evidence + review checks   memory + SQLite
                               │            │
               original review modules   RxNorm, openFDA
```

The agent loop is hosted here on the Messages API. The project already had tool schemas in that format, and local hosting keeps approvals, evidence checks and stored history on the user's machine. The [server README](../backend/README.md) has the code map and API.

### Left out on purpose

- **Multiple agents:** one agent with a few tools covers this task.
- **Code, shell and general file access:** nothing here needs them, and they would widen the risk.
- **Speech input:** browser speech recognition can send health information to a third party. Operating system dictation works in the question box.
- **Calendar export:** the schedule uses example hours, which should not become dose reminders.
- **Memory without approval:** health details are saved only when the user agrees or types them.

## 6. Configuration still needed

| Feature | Needs |
| --- | --- |
| Claude reasoning, label photos | Anthropic credentials (see the server README) |
| Use from another device | `HOST`, `ACCESS_TOKEN`, `ALLOWED_HOSTS` and an HTTPS proxy |
| Embedding search | Ollama and `EMBEDDINGS_MODEL` |
| RxNorm, openFDA | Internet access. No key |

## 7. Testing

| Check | Result |
| --- | --- |
| Automated tests (`npm test`) | 36 of 36 pass, including the original 3 and the original demo script |
| Browser: built-in planner through the server | Pass: review, feedback, report, memory, settings, history |
| Browser: scripted Claude replies | Pass: photo, question, approval, rejected draft, cancel, HTML in replies shown as text |
| Browser: access token | Pass: wrong token, sign in, sign out |
| Browser: no server, and opened as a file | Pass: original modes work |
| Browser: phone width (390 px) | Pass: no sideways scrolling |
| Package audit | No known vulnerabilities |
| Live Claude | **Not tested.** No credentials were available. The real SDK was tested against a local stand-in |
| Live RxNorm | Pass: names checked directly and in a full review through the server |
| Live openFDA | Pass: eight drug and brand lookups. This run exposed a wrong product choice for metformin and missing interaction text for over-the-counter drugs. Both are fixed |
| Ollama chat mode and real embeddings | **Not tested** |

The browser checks were run by hand-started scripts and are not part of the repository.

## 8. Limitations and next steps

**Limitations**

- The dataset holds three illustrative interaction pairs. It cannot establish that a list is safe, and nothing here has had clinical validation.
- The wording check for treatment advice uses patterns. It backs up Claude's instructions and can miss or wrongly reject a sentence.
- An entry with several daily times is placed once in the schedule, at the first time read. This was already the case.
- The server is designed for one person. Data is stored unencrypted.
- A label lookup quotes one product. For a generic name, several manufacturers' labels exist and the server picks one that has that single ingredient.
- Cost figures are estimates from a price table in the code.

**Recommended next, in order**

1. Try real reviews with Claude and a set of example lists before relying on its wording.
2. Replace the demonstration pairs with a licensed, clinically reviewed interaction source.
3. Support several daily times for each entry.
4. Add separate accounts and encrypted storage before anyone else uses it.
