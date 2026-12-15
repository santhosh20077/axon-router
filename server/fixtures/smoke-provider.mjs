import http from 'node:http';

// Deterministic local provider for browser smoke checks. Never forwards requests.
const port = Number(process.env.MOCK_PROVIDER_PORT || 3191);
http.createServer(async (req, res) => {
  if (req.url === '/v1/models') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'smoke-lead' }, { id: 'smoke-worker' }] }));
    return;
  }
  if (req.url !== '/v1/chat/completions' || req.method !== 'POST') {
    res.writeHead(404); res.end(); return;
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body;
  try { body = JSON.parse(raw); } catch { res.writeHead(400); res.end(); return; }
  const messages = body.messages || [];
  const prompt = messages.map((m) => m.content || '').join('\n');
  if (messages.at(-1)?.content?.includes('Overall context: SMOKE_TEAM')) {
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
  if (messages.at(-1)?.content?.includes('SMOKE_SLOW')) await new Promise((resolve) => setTimeout(resolve, 30000));
  if (prompt.includes('SMOKE_FAIL') && body.model !== 'smoke-worker') {
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Simulated provider unavailable' } }));
    return;
  }
  if (body.stream && body.model !== 'smoke-worker' && messages.at(-1)?.content?.includes('SMOKE_PARTIAL')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'Partial answer' }, finish_reason: null }] }) + '\n\n');
    res.end('data: ' + JSON.stringify({ error: { message: 'Simulated stream interruption' } }) + '\n\n');
    return;
  }
  let content = 'Smoke response';
  if (messages.at(-1)?.content?.includes('SMOKE_HTML_PREVIEW')) {
    content = '```html\n<button id="counter" onclick="this.textContent=\'Clicked\'">Click me</button>\n```\n```css\nbutton{color:red}\n```';
  } else if (messages.at(-1)?.content?.includes('SMOKE_REACT_PREVIEW')) {
    content = '```tsx\nexport default function App() { return <h1>React preview works</h1> }\n```';
  } else if (prompt.includes('Break this request into parallel subtasks')) {
    content = JSON.stringify({ subtasks: [
      { role: 'Builder', modelClass: 'code', instruction: 'Build the page' },
      { role: 'Reviewer', modelClass: 'fast-small', instruction: 'Review the page' },
    ] });
  } else if (prompt.includes('Sub-Agent Results')) content = 'Combined smoke response';
  else if (messages.at(-1)?.role === 'tool') content = prompt.includes('format_ticket') ? 'Ticket formatted' : 'The result is 5.';
  else if (body.tools?.some((t) => t.function?.name === 'format_ticket') && prompt.includes('SMOKE_CUSTOM')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
      { id: 'ticket-1', type: 'function', function: { name: 'format_ticket', arguments: '{"subject":"Login"}' } },
    ] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
    return;
  }
  else if (body.tools?.length && prompt.includes('Calculate 2+3')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [
      { id: 'math-1', type: 'function', function: { name: 'math_evaluate', arguments: '{"expression":"2+3"}' } },
    ] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
    return;
  }
  if (body.stream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }) + '\n\n');
    res.end('data: [DONE]\n\n');
  } else {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
  }
}).listen(port, '127.0.0.1', () => console.log('AXON smoke provider listening on ' + port));
