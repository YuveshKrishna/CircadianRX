# CircadianRx review agent

Open `index.html` from the `circadianrx` folder and select **Prepare for a pharmacist visit** to review the four demo entries. Edit the list under **My medications** to review your own inputs.

The built-in question interpreter runs entirely in the browser. It uses a small TF-IDF nearest-example classifier to select interaction, name, schedule, or visit-preparation tools. For a visit, the agent runs all three checks and assembles questions from the results. Each request starts from the current list. The interaction tool checks three demonstration pairs and duplicate names. The schedule tool compares explicit HH:MM mentions with the entered sleep window. The original analysis button can query RxNorm for names.

## Optional review agent server

The server adds multi-step reviews, saved history and memory, approvals, drug label lookups and, with Claude credentials, free-form planning and label photos. Start it as described in the [server README](../backend/README.md), then open <http://127.0.0.1:3001/>. The mode menu gains **Review agent**, and **Agent activity** shows its history, memory and permissions. The two modes below keep working with or without the server.

## Optional local language model

Install [Ollama](https://ollama.com/download) and start its local service. Run `ollama serve` if the service is not already running. Download the model once with `ollama pull qwen2.5:1.5b`.

From the directory containing this README, run:

```sh
python3 -m http.server 8765 --bind 127.0.0.1
```

Open [CircadianRx on localhost](http://127.0.0.1:8765/) and select **Ollama · local language model**. The app sends the typed question to the local Ollama chat API and validates the returned tool choices. The browser executes the tools and displays the source records. Model setup is optional for built-in mode.

The prototype uses illustrative data and has not undergone clinical validation. Take medication decisions to a pharmacist or prescriber.
