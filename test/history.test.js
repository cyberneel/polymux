import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Transcripts live under ~/.claude/projects: a scratch HOME, so the real ones are never read.
process.env.HOME = process.env.USERPROFILE = mkdtempSync(join(tmpdir(), 'ccdeck-history-'));
const ROOT = resolve('/work'); // C:\work on Windows
process.env.POLYMUX_ROOTS = ROOT;
const { listHistory, cliHistory, keepCliTitles } = await import('../src/history.js');
const { projectDir, slash } = await import('../src/platform.js');
const DECK = join(ROOT, 'cyberdeck'), IDEAS = JSON.stringify([pathToFileURL(join(ROOT, 'ideas')).href]);

test('History leaves out `claude -p` runs, even one whose prompt names a session', async () => {
  const dir = join(process.env.HOME, '.claude', 'projects', projectDir(DECK));
  mkdirSync(dir, { recursive: true });
  const line = (entrypoint, text) => [
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue' }),
    JSON.stringify({ type: 'user', entrypoint, cwd: DECK, message: { role: 'user', content: text } }),
  ].join('\n') + '\n' + 'x'.repeat(200);
  writeFileSync(join(dir, '11111111-1111-1111-1111-111111111111.jsonl'), line('cli', 'Pager firmware: ANCS client'));
  writeFileSync(join(dir, '22222222-2222-2222-2222-222222222222.jsonl'), line('sdk-cli', 'Grade these replies about the CyberDeck session'));
  const h = await listHistory();
  assert.deepEqual(h.sessions.map((s) => s.title), ['Pager firmware: ANCS client']);
  assert.equal(h.total, 1);
  assert.equal(h.sessions[0].cwd, slash(DECK));
});

test('past Codex and agy conversations list from their indexes, only interactive ones in a folder a session can open', async () => {
  const dir = join(process.env.HOME, '.gemini', 'antigravity-cli');
  mkdirSync(dir, { recursive: true });
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(join(dir, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries (conversation_id text, title text, workspace_uris text, last_modified_time datetime, nesting_depth integer)');
  const add = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
  add.run('aaaaaaaa-0000-4000-8000-000000000001', 'Reel formats', IDEAS, '2026-11-22 18:21:45.657793569+00:00', 0);
  add.run('aaaaaaaa-0000-4000-8000-000000000002', 'Scratch run', JSON.stringify([pathToFileURL(resolve('/tmp/x')).href]), '2026-11-22 19:00:00+00:00', 0);
  add.run('aaaaaaaa-0000-4000-8000-000000000003', 'Subagent', IDEAS, '2026-11-22 19:00:00+00:00', 1);
  db.close();
  mkdirSync(join(process.env.HOME, '.codex'));
  const cx = new DatabaseSync(join(process.env.HOME, '.codex', 'state_5.sqlite'));
  cx.exec(`CREATE TABLE threads (id text, title text, name text, cwd text, git_branch text, source text, archived integer,
    updated_at integer, updated_at_ms integer)`);
  const put = cx.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  put.run('01a113cc-0000-7000-8000-000000000001', 'fix the parser please', 'Parser fix', DECK, 'main', 'cli', 0, 1795300000, 1795300000000);
  put.run('01a113cc-0000-7000-8000-000000000002', 'one-shot', null, DECK, null, 'exec', 0, 1795300000, 1795300000000);
  put.run('01a113cc-0000-7000-8000-000000000003', 'old', null, DECK, null, 'cli', 1, 1795300000, 1795300000000);
  cx.close();
  // A tile's own name outlives it (an unnamed tile, titled by its tmux name, records nothing).
  keepCliTitles([{ name: 'ccdeck-a1', kind: 'agy', liveSessionId: 'aaaaaaaa-0000-4000-8000-000000000001', title: 'reel ideas' },
    { name: 'ccdeck-b2', kind: 'codex', liveSessionId: '01a113cc-0000-7000-8000-000000000001', title: 'b2' }]);
  assert.deepEqual((await cliHistory()).map((s) => [s.sessionId.slice(-1), s.kind, s.cwd, s.title, s.lastModified, s.gitBranch]), [
    ['1', 'agy', slash(join(ROOT, 'ideas')), 'reel ideas', Date.parse('2026-11-22T18:21:45.657Z'), ''],
    ['1', 'codex', slash(DECK), 'Parser fix', 1795300000000, 'main'],
  ]);
});
