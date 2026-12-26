# Stage 2 tool interface

From the backend folder, run `npm ci` and `npm run test:tools`. The tests use demo aliases and a controlled RxNorm response, so they work offline after installation. To inspect all seven tool definitions, run:

```sh
node --input-type=module -e 'import {tools} from "./src/tools/schemas.js"; console.log(JSON.stringify(tools, null, 2))'
```

To try a lookup and view its JSON output:

```sh
node --input-type=module <<'JS'
import { createToolSession } from "./src/tools/session.js";
const review = createToolSession();
const result = await review.execute("lookup_evidence", { drug: "Lipitor", topic: "timing" });
console.log(JSON.stringify(result, null, 2));
JS
```

Use one tool session per review. The application can choose any tool with the required inputs. For a compound review, pass the returned IDs as follows.

| Tool | Input | Result |
| --- | --- | --- |
| resolve_medication | name, optional dose and instructions copied from the input | med ID, identity and its source, original input |
| screen_interactions | resolved_meds array of med IDs | demo findings with source references, unmatched identities, uncovered pairs |
| get_timing_guidance | med ID | timing ID, original classification, instruction or demo evidence reference |
| build_schedule | meds and timing ID arrays in corresponding order, sleep_start and sleep_end | event IDs and the original per-event results with provenance |
| detect_conflicts | event IDs, sleep_start and sleep_end | scheduling conflicts and the local rule supporting each flag |
| lookup_evidence | drug name or demo alias, topic | timing or interaction records with source references |
| ask_user | question | awaiting_user and pending_question |

A top-level `insufficient_evidence` result may still carry sourced individual findings. Inspect the status on each finding or event. `ok` means the operation returned supported output within its documented scope. A schedule result describes the prototype's hour-level placement. An example time of day is not a confirmed prescription time. An instruction reference points to the text supplied to the resolver. It does not independently verify that text.

A session holds original tool results in memory. Pass their IDs to dependent calls. The executor validates arguments against the published schemas. A missing prerequisite yields `insufficient_evidence`. A malformed call yields `invalid_request`. After `ask_user`, subsequent calls return the pending question. Once the application receives the user's reply, it can call `review.resume()` and supply that reply to the planner.

The review agent adds more tools and the approval and retry rules in `catalog.js` and `registry.js`. See the [server README](../../README.md).
