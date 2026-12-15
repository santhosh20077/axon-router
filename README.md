# AXON Control Console

AXON provides a multi-provider LLM gateway and an Agent Studio for direct chat, tool calls, and multi-agent orchestration.

## Local development

Install dependencies with `npm install`, then run `npm run dev`. Open http://localhost:3000. Development mode watches backend files and restarts when they change. Set `PORT` to change the port and `OMNIROUTE_DB_PATH` to use a different SQLite database. Provider credentials and model settings are managed in the console.

## Verification

Run these commands from the project directory.

```powershell
npm run lint
npm test
npm run test:integration
npx playwright install chromium
npm run test:browser
npm run build
```

The tests use local fixtures and do not require provider credentials. They cover routing, model discovery, tool permissions, cancellation, session validation, orchestration, and sub-agent management. The HTTP integration test starts isolated local servers and a temporary database to verify custom tools in workers, streaming, concurrent-request rejection and cancellation recovery. The browser test builds the app and verifies navigation, theme switching, sub-agent editing and interrupted-response recovery in Chromium.

## Browser smoke testing

Use a separate database and ports to avoid changing live conversations or credentials. In one PowerShell window, run the local mock provider.

```powershell
node server/fixtures/smoke-provider.mjs
```

In a second window, start an isolated AXON instance.

```powershell
$env:PORT = '3188'
$env:OMNIROUTE_DB_PATH = Join-Path $env:TEMP ("axon-smoke-" + [guid]::NewGuid().ToString() + ".db")
npm run dev
```

In a third window, seed the isolated instance once.

```powershell
$env:AXON_SMOKE_URL = 'http://127.0.0.1:3188'
node server/fixtures/seed-smoke.mjs
```

Open http://127.0.0.1:3188. The prompt `Calculate 2+3` exercises a tool call in direct chat. An orchestrated request exercises planning and parallel workers. The prompt `SMOKE_FAIL` simulates a provider outage on the lead model. Choose smoke-worker from the retry picker to verify recovery. The mock does not forward requests to external services. Stop both processes when finished.

## Agent research tools and code previews

Agent Studio includes GitHub repository search, npm package information, Wikipedia search and Crossref paper search. New chats enable these read-only tools by default. For existing chats, enable them under Agent settings → Tools. Search terms are sent to the respective public services, which may apply rate limits.

The coding tools also include MDN documentation search, GitHub issue search, source file reading and release notes, Stack Overflow search and answer reading, PyPI package information, and OSV dependency advisory checks. Use **Inspector → Tools → Enable coding tools** to enable the read-only coding tools for an existing chat. The tool search field filters the list. Public services can rate-limit requests and may return incomplete results.

HTML, SVG, JSX and TSX code blocks show an interactive sandbox preview in chat. HTML previews also incorporate CSS and JavaScript blocks from the same response. Use View code to switch back, Download to save a snippet, and the desktop or mobile buttons to resize the preview. React previews support React imports and require a default export or named App component. External packages and network requests inside previews are restricted. Other languages remain available as code blocks.

## Local access security

AXON listens on `127.0.0.1` by default and rejects untrusted host headers and cross-site writes. For a trusted reverse proxy, set `AXON_HOST` to the desired bind address and `AXON_ALLOWED_HOSTS` to a comma-separated list of hostnames. The admin API has no built-in user authentication. Use an authenticated reverse proxy and TLS before exposing it to a network. Do not expose the console directly to the internet.

Keep provider credentials in your local environment or the console. The local database, environment files and browser logs are excluded from Git. Never commit the vault master key.

## Provider errors

Agent requests allow 180 seconds per attempt by default. Set `AXON_AGENT_TIMEOUT_MS` to change the limit, up to 600000 milliseconds. Streaming activity resets the idle timer. Auto lead selection considers capability, success rate and latency once a model has at least five successful observations and an 85% success rate. With insufficient data it falls back to the reasoning-large route. Automatic leads can retry a measured backup before output starts. A manually selected lead remains pinned. Interrupted responses remain available to copy until the next run or session change.

A provider can return an error even when AXON is healthy. Agent Studio displays the error and offers retry and model selection. The Cloudflare Playground adapter requires Playwright and Chromium in the upstream OmniRoute deployment. Run that deployment's Playwright CLI with `install chromium` to install the matching browser. The local upstream runtime was installed and verified with direct and orchestrated requests. Live provider availability and credentials are outside the local test suite.
