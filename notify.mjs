import { open, readFile, mkdir, chmod, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { validateHeaderName, validateHeaderValue } from 'node:http';

const dir = join(homedir(), '.config', 'harness-notify');
const path = join(dir, 'config.json');
const requireValid = condition => { if (!condition) throw new Error('invalid input'); };

async function init() {
  const example = await readFile(new URL('./config.example.json', import.meta.url));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  requireValid((await lstat(dir)).isDirectory());
  await chmod(dir, 0o700);
  let file;
  try { file = await open(path, 'wx', 0o600); }
  catch (e) { if (e.code === 'EEXIST') return; throw e; }
  try { await file.writeFile(example); } finally { await file.close(); }
}

async function config() {
  const d = await lstat(dir), f = await lstat(path);
  requireValid(d.isDirectory() && (d.mode & 0o777) === 0o700 && f.isFile() && (f.mode & 0o777) === 0o600);
  const { webhook_url, headers } = JSON.parse(await readFile(path, 'utf8'));
  requireValid(typeof webhook_url === 'string' && !/[<>\s]/.test(webhook_url));
  const url = new URL(webhook_url);
  requireValid(!url.username && !url.password && !url.hash && (url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname))));
  requireValid(headers && typeof headers === 'object' && !Array.isArray(headers));
  for (const [key, value] of Object.entries(headers)) {
    validateHeaderName(key);
    requireValid(!['host', 'content-type', 'content-length', 'transfer-encoding'].includes(key.toLowerCase()));
    requireValid(typeof value === 'string' && value.trim() && !/[<>]/.test(value));
    validateHeaderValue(key, value);
  }
  return { url, headers };
}

async function payload() {
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk;
    requireValid(input.length <= 65536);
  }
  const { session_id, status, cwd, log_path, output } = JSON.parse(input);
  requireValid([session_id, status, cwd].every(v => typeof v === 'string' && v.length));
  requireValid((log_path === null || typeof log_path === 'string') && typeof output === 'string');
  const tail = output.slice(-4096).replace(/[\r\n]+$/, '');
  return { session_id, status, cwd, log_path, output_tail: tail ? tail.split(/\r\n|\r|\n/).slice(-5) : [] };
}

async function main(args) {
  if (!args.length) return; // No opt-in: don't read stdin or config, don't send.
  requireValid(args.length === 1);
  if (args[0] === '--init') return init();
  if (args[0] === '--check') { await config(); return; }
  requireValid(args[0] === '--send');
  const { url, headers } = await config();
  const response = await fetch(url, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(await payload()), redirect: 'error', signal: AbortSignal.timeout(3000),
  });
  await response.body?.cancel();
  requireValid(response.ok);
}

try { await main(process.argv.slice(2)); }
catch { // Error messages from URL/header validation can include credentials.
  console.error('harness-notify: check arguments, event, configuration, permissions and receiver');
  process.exitCode = 1;
}
