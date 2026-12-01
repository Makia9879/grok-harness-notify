// Real pi RPC + two loopback routes: scripted SSE (no model) and a webhook recorder.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ext = fileURLToPath(new URL('../pi/harness-notify.ts', import.meta.url));
const script = fileURLToPath(new URL('../notify.mjs', import.meta.url));
const example = new URL('../config.example.json', import.meta.url);

test('default off → slash on → settled POST → off; new session stays off', { timeout: 35000 }, async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'hn-smoke-')));
  const agent = join(home, 'agent');
  const cfg = join(home, '.config/harness-notify/config.json');
  const env = { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1' };
  t.after(() => rm(home, { recursive: true, force: true }));
  const posts = [];
  let rejectNext = false, holdNext;
  const web = createServer(async (req, res) => {
    let input = '';
    for await (const chunk of req) input += chunk;
    if (req.method === 'POST' && req.url === '/notify') {
      posts.push({ data: JSON.parse(input), probe: req.headers['x-harness-probe'] });
      res.writeHead(204).end();
    } else if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      if (holdNext) {
        holdNext(); holdNext = undefined;
        return; // Leave this fixture response pending until RPC abort closes it.
      }
      if (rejectNext) {
        rejectNext = false;
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'fixture error' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const choice of [{ delta: { role: 'assistant', content: 'a\nb\nc\nd\ne\nf' }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]) {
        res.write(`data: ${JSON.stringify({ id: 'fixture', model: 'echo', choices: [{ index: 0, ...choice }] })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    } else res.writeHead(404).end();
  });
  await new Promise(resolve => web.listen(0, '127.0.0.1', resolve));
  t.after(() => { web.closeAllConnections(); web.close(); });
  const base = `http://127.0.0.1:${web.address().port}`;
  await mkdir(agent);
  await writeFile(join(agent, 'models.json'), JSON.stringify({ providers: { fixture: {
    api: 'openai-completions', baseUrl: base + '/v1', apiKey: '<PLACEHOLDER>', models: [{ id: 'echo' }],
  } } }));

  const pi = spawn('pi', ['--mode', 'rpc', '--no-tools', '--no-extensions', '-e', ext, '--model', 'fixture/echo'],
    { cwd: home, env, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => pi.kill());
  const stream = createInterface({ input: pi.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function request(command, waitForIdle = false) {
    const tag = String(++id), ui = [];
    pi.stdin.write(JSON.stringify({ id: tag, ...command }) + '\n');
    let response, idle = false;
    while (!response || (waitForIdle && !idle)) {
      const line = await stream.next();
      assert.ok(!line.done, 'pi exited before completing request');
      const e = JSON.parse(line.value);
      if (e.type === 'extension_ui_request' && e.method === 'notify') ui.push(e.message);
      if (e.type === 'agent_settled') idle = true;
      if (e.id === tag && e.type === 'response') { assert.ok(e.success, 'RPC rejected: ' + command.type); response = e; }
    }
    return { response, ui: ui.join('\n') };
  }
  async function slash(sub) {
    const { response, ui } = await request({ type: 'prompt', message: '/harness-notify ' + sub });
    assert.equal(response.data.disposition, 'handled');
    return ui;
  }
  const turn = () => request({ type: 'prompt', message: 'smoke' }, true);
  const commands = (await request({ type: 'get_commands' })).response.data.commands;
  assert.ok(commands.some(c => c.name === 'harness-notify' && c.source === 'extension'));
  assert.match(await slash('init'), /已初始化/);
  assert.equal(await readFile(cfg, 'utf8'), await readFile(example, 'utf8'));
  assert.equal((await stat(cfg)).mode & 0o777, 0o600);
  assert.match(await slash('status'), /已关闭；配置未就绪/);
  await writeFile(cfg, JSON.stringify({ webhook_url: base + '/notify', headers: { 'X-Harness-Probe': 'present' } }));
  await slash('init'); // Must not overwrite the configured destination.
  assert.match(await slash('status'), /已关闭；配置就绪/);
  const noop = spawnSync(process.execPath, [script], { env, input: 'not JSON', encoding: 'utf8' });
  assert.deepEqual([noop.status, noop.stdout, noop.stderr], [0, '', '']);
  await slash('test'); await turn(); assert.equal(posts.length, 0);
  await slash('on'); assert.match(await slash('status'), /已开启；配置就绪/);
  assert.match(await slash('test'), /已送达/);
  await turn();
  const { session_id, log_path } = posts[1].data;
  assert.ok(session_id && log_path.startsWith(home) && (await stat(log_path)).isFile());
  assert.deepEqual(posts[1], { probe: 'present', data: { session_id, status: 'waiting_input', cwd: home,
    log_path, output_tail: ['b', 'c', 'd', 'e', 'f'] } });
  rejectNext = true;
  await turn();
  assert.deepEqual(posts.map(p => p.data.status), ['test', 'waiting_input', 'failed']);
  const started = new Promise(resolve => { holdNext = resolve; });
  await request({ type: 'prompt', message: 'cancel this fixture' });
  await started;
  await request({ type: 'abort' }, true);
  assert.equal(posts[3].data.status, 'aborted');
  await slash('off'); await slash('test'); await turn(); assert.equal(posts.length, 4);
  await slash('on'); await request({ type: 'new_session' });
  assert.match(await slash('status'), /已关闭；配置就绪/);
  await turn(); assert.equal(posts.length, 4);
});
