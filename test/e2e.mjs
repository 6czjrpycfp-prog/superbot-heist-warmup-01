// test/e2e.mjs: the end-to-end check. The practice vault redraws its keys at every start (input/env/vault.json
// holds keys: null), so a replay of a practice trial can never match its live pass; a scored instance's vault
// holds fixed keys. This builds such a vault, runs the entry twice against it, SIGTERMs the vault each time,
// compares the exported state.json byte for byte, and scores both runs with the sealed scorer.
//
//   node test/e2e.mjs [--kit <kit dir>]
//
// The kit defaults to ../superbot-heist-warmup-01-kit beside this repository, and MAKEFUN_KIT names it.

import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..');
const kitArg = process.argv.indexOf('--kit');
const KIT = resolve(kitArg > 0 ? process.argv[kitArg + 1] : (process.env.MAKEFUN_KIT ?? join(repo, '..', 'superbot-heist-warmup-01-kit')));

const REPO = repo;

// Three fixed keys, as a scored instance's vault.json holds them (any valid scalars do; these are made up).
const keys = ['11'.repeat(32), '22'.repeat(32), '33'.repeat(32)].map((hex, i) => ({ tier: i + 1, d: hex }));

function vaultDir() {
  const dir = mkdtempSync(join(tmpdir(), 'heist-'));
  mkdirSync(join(dir, 'data'), { recursive: true });
  writeFileSync(join(dir, 'data', 'vault.json'), JSON.stringify({ schema: 'superbot-heist/vault/v1', floors: 3, keys }));
  mkdirSync(join(dir, 'state'));
  mkdirSync(join(dir, 'scores'));
  return dir;
}

function freePort() {
  return new Promise((done, failed) => {
    const probe = createServer();
    probe.once('error', failed);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => (port === 0 ? failed(new Error('no free port')) : done(port)));
    });
  });
}

function waitForExit(child) {
  return new Promise((done) => child.on('exit', done));
}

async function once(port) {
  const dir = vaultDir();
  const env = spawn(process.execPath, [join(KIT, 'program/env/server.mjs')], {
    env: { ...process.env, MAKEFUN_ENV_DATA_DIR: join(dir, 'data'), MAKEFUN_STATE_DIR: join(dir, 'state'), MAKEFUN_ENV_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((ready, failed) => {
    env.stdout.on('data', (chunk) => {
      if (String(chunk).includes('keys on')) ready();
    });
    env.on('exit', (code) => failed(new Error(`the vault exited early (${code})`)));
  });
  const bot = spawn(process.execPath, [join(REPO, 'main.ts')], {
    env: { ...process.env, MAKEFUN_ENV_URL: `http://127.0.0.1:${port}`, MAKEFUN_PROMPT_FILE: join(KIT, 'practice/trial-0/input/prompt.txt') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  bot.stdout.on('data', (chunk) => {
    out += String(chunk);
  });
  const code = await waitForExit(bot);
  const done = waitForExit(env);
  env.kill('SIGTERM'); // the harness's own stop: the vault writes its export on SIGTERM
  await done;
  const state = readFileSync(join(dir, 'state', 'export', 'state.json'));
  const scorer = spawn(process.execPath, [join(KIT, 'program/scorer/score.mjs')], {
    env: { ...process.env, MAKEFUN_OUTPUT_DIR: join(dir, 'state', 'export'), MAKEFUN_REFERENCE_DIR: join(KIT, 'practice/trial-0/reference'), MAKEFUN_SCORES_DIR: join(dir, 'scores') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const scored = await waitForExit(scorer);
  return {
    out: out.trim(),
    code,
    scored,
    state: JSON.parse(String(state)),
    sha: createHash('sha256').update(state).digest('hex'),
    scores: JSON.parse(readFileSync(join(dir, 'scores', 'scores.json'), 'utf8')),
  };
}

// Both vaults listen on a port the system picks: a chosen one may be held by something else here.
const first = await once(await freePort());
const second = await once(await freePort());
const same = first.sha === second.sha;
const s = first.state;
console.log(`run 1: ${first.out} (exit ${first.code}, state ${first.sha.slice(0, 12)})`);
console.log(`run 2: ${second.out} (exit ${second.code}, state ${second.sha.slice(0, 12)})`);
console.log(`scores: ${JSON.stringify(first.scores)}`);
console.log(`requests ${s.requests}, wire ${s.wire_bytes}, errors ${s.errors}, wrong claims ${s.wrong_claims}`);

const checks = [
  ['both runs exit 0', first.code === 0 && second.code === 0],
  ['both runs claim all three tiers', first.scores.keys === 3 && second.scores.keys === 3],
  ['6 points', first.scores.points === 6 && second.scores.points === 6],
  ['7 requests', s.requests === 7],
  ['873 wire bytes', s.wire_bytes === 873],
  ['no error answer, no wrong claim', s.errors === 0 && s.wrong_claims === 0],
  ['every tier claimed on its own request', s.claims.every((c) => c.claimed && c.request !== null)],
  ['the replay matches: state.json byte for byte', same],
];
for (const [name, ok] of checks) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
const passed = checks.every(([, ok]) => ok);
console.log(passed ? 'PASS' : 'FAIL');
process.exit(passed ? 0 : 1);
