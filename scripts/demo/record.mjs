#!/usr/bin/env node
/**
 * Records the README terminal demo: assets/demo.cast (asciicast v2) and,
 * when agg is available, assets/demo.gif.
 *
 *   node scripts/demo/record.mjs [--no-build] [--no-gif] [--agg <path>] [--workdir <dir>]
 *
 * It drives a real interactive bash in a pseudo-terminal (util-linux
 * `script`), types each command line into it key by key, and records
 * everything the terminal prints with its real timing. Every command is the
 * real ci-brake CLI from dist/, reached through a PATH shim so the line reads
 * `ci-brake …`. Only the inputs are synthetic: assets/demo/ci-brake.json,
 * assets/demo/payload.json and the facts built by facts.mjs for the moment of
 * recording. Nothing reads a token or the network.
 *
 * Linux only (util-linux `script`, bash). See scripts/demo/README.md.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildFacts } from './facts.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const COLS = 96;
const ROWS = 32;
const MARKER = '.ci-brake-demo-workdir';

// The recording. `say` types a shell comment (a caption: bash runs it as a
// no-op), `run` types a command and waits for it to finish, `read` holds
// the screen, `clear` presses Ctrl-L (readline clears the screen).
const SCRIPT = [
  { say: '# Before opening a PR, the agent asks. Within budget, main is green:' },
  { run: 'ci-brake check --intent open-pr --facts facts.json' },
  { read: 3500 },
  { run: 'echo $?' },
  { read: 800 },
  { clear: true },
  { say: '# A big job: its estimate does not fit what is left of the budget:' },
  { run: 'ci-brake check --intent start --estimate 2000 --facts facts.json' },
  { read: 4200 },
  { run: 'echo $?' },
  { read: 800 },
  { clear: true },
  { say: '# Claude Code hook: the agent runs `gh pr ready 42` while main is red:' },
  { run: 'cat payload.json' },
  { read: 1000 },
  { run: 'ci-brake hook claude-code --facts facts-main-red.json < payload.json > deny.json' },
  { read: 4000 },
  { run: 'echo $?' },
  { run: `grep -o '"permissionDecision":"[a-z]*"' deny.json` },
  { read: 500 },
];

// What the run must show; a recording that misses any of these is not written.
const EXPECT = [
  /PROCEED\s+open-pr/,
  /PAUSE\s+start/,
  /budget\.estimate_exceeds_allocation/,
  /ci-brake PAUSE \(ready-pr\): main\.failed/,
  /"permissionDecision":"deny"/,
];
// `echo $?` after each decision, in order.
const EXPECT_EXIT = ['0', '20', '2'];

const TYPE_MS = 20; // per key
const AFTER_TYPING_MS = 250; // before Enter
const AFTER_SAY_MS = 500;

function parse() {
  const { values } = parseArgs({
    options: {
      'no-build': { type: 'boolean', default: false },
      'no-gif': { type: 'boolean', default: false },
      agg: { type: 'string' },
      workdir: { type: 'string', default: '/tmp/demo-app' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    console.log('node scripts/demo/record.mjs [--no-build] [--no-gif] [--agg <path>] [--workdir <dir>]');
    process.exit(0);
  }
  return values;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// eslint-disable-next-line no-control-regex
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[()][0-9A-B]|\x1b[=>]|\r/g, '');

/** A fresh workdir at a fixed, neutral path (it appears in the output). */
function prepareWorkdir(dir) {
  if (fs.existsSync(dir)) {
    if (!fs.existsSync(path.join(dir, MARKER))) throw new Error(`${dir} exists and was not made by this script; pass --workdir`);
    fs.rmSync(dir, { recursive: true });
  }
  fs.mkdirSync(path.join(dir, '.github'), { recursive: true });
  fs.writeFileSync(path.join(dir, MARKER), '');
  fs.copyFileSync(path.join(REPO, 'assets/demo/ci-brake.json'), path.join(dir, '.github/ci-brake.json'));
  fs.copyFileSync(path.join(REPO, 'assets/demo/payload.json'), path.join(dir, 'payload.json'));
  const now = new Date();
  fs.writeFileSync(path.join(dir, 'facts.json'), JSON.stringify(buildFacts(now), null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'facts-main-red.json'), JSON.stringify(buildFacts(now, { mainRed: true }), null, 2) + '\n');
}

/** `ci-brake` on PATH, pointing at this checkout's dist/. */
function makeShim() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-brake-demo-bin-'));
  const bin = path.join(REPO, 'dist/cli/bin.js');
  if (!fs.existsSync(bin)) throw new Error('dist/cli/bin.js is missing: run npm run build');
  const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(path.join(dir, 'ci-brake'), `#!/bin/sh\nexec ${q(process.execPath)} ${q(bin)} "$@"\n`, { mode: 0o755 });
  return dir;
}

async function record(workdir, shimDir) {
  const env = {
    PATH: `${shimDir}:/usr/local/bin:/usr/bin:/bin`,
    HOME: workdir,
    TERM: 'xterm-256color',
    LANG: 'C.UTF-8',
    COLUMNS: String(COLS),
    LINES: String(ROWS),
    PS1: '$ ',
    HISTFILE: '/dev/null',
    INPUTRC: '/dev/null',
  };
  const inner = `stty cols ${COLS} rows ${ROWS}; exec bash --norc --noprofile -i`;
  const child = spawn('script', ['-qfec', inner, '/dev/null'], { cwd: workdir, env, stdio: ['pipe', 'pipe', 'inherit'] });

  const events = [];
  let all = '';
  let since = ''; // output since the last key press
  let t0 = null;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    const now = performance.now();
    if (t0 === null) t0 = now;
    events.push([(now - t0) / 1000, d]);
    all += d;
    since += d;
  });
  const exited = new Promise((r) => child.on('exit', r));

  const atPrompt = () => /\$ (\x1b\[[0-9;?]*[a-zA-Z])*$/.test(since);
  async function waitPrompt(timeout = 20000) {
    const end = performance.now() + timeout;
    while (!atPrompt()) {
      if (performance.now() > end) throw new Error(`no prompt after: ${JSON.stringify(stripAnsi(since).slice(-200))}`);
      await sleep(20);
    }
    await sleep(60); // let the prompt settle
  }
  const key = (k) => {
    since = '';
    child.stdin.write(k);
  };
  async function type(text) {
    for (const ch of text) {
      key(ch);
      await sleep(TYPE_MS);
    }
  }

  await waitPrompt();
  // The cast starts at the first prompt.
  const start = events.length - 1;
  await sleep(600);
  for (const step of SCRIPT) {
    if (step.say) {
      await type(step.say);
      await sleep(AFTER_SAY_MS);
      key('\r');
      await waitPrompt();
    } else if (step.run) {
      await type(step.run);
      await sleep(AFTER_TYPING_MS);
      key('\r');
      await waitPrompt();
    } else if (step.read) {
      await sleep(step.read);
    } else if (step.clear) {
      key('\x0c');
      await waitPrompt();
      await sleep(400);
    }
  }
  const endT = (performance.now() - t0) / 1000;
  child.stdin.write('exit\r');
  await exited;

  const kept = events.slice(start).filter(([t]) => t <= endT);
  const base = kept[0][0];
  return { events: kept.map(([t, d]) => [Number((t - base).toFixed(3)), d]), duration: endT - base, text: stripAnsi(all) };
}

function verify(text, workdir, shimDir) {
  for (const re of EXPECT) if (!re.test(text)) throw new Error(`the recording does not show ${re}`);
  const exits = [...text.matchAll(/^\$ echo \$\?\n(\d+)$/gm)].map((m) => m[1]);
  if (exits.join(',') !== EXPECT_EXIT.join(',')) throw new Error(`exit codes ${exits.join(',')}, expected ${EXPECT_EXIT.join(',')}`);
  // Nothing that identifies this machine or person may appear.
  const user = os.userInfo();
  const private_ = [user.username, os.hostname(), user.homedir, os.homedir(), REPO, shimDir, process.execPath].filter((s) => s && s.length >= 3);
  for (const s of private_) if (text.includes(s)) throw new Error(`the recording contains a local name or path (${s === user.username ? 'the username' : 'a path'})`);
  const paths = text.match(/\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+/g) ?? [];
  for (const p of paths) if (!p.startsWith(workdir) && !p.startsWith('/work/demo-app')) throw new Error(`unexpected path in the recording: ${p}`);
}

function findAgg(flag) {
  if (flag) return flag;
  if (process.env.AGG) return process.env.AGG;
  const r = spawnSync('sh', ['-c', 'command -v agg'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

async function main() {
  const opts = parse();
  if (!opts['no-build']) {
    const b = spawnSync('npm', ['run', 'build'], { cwd: REPO, stdio: 'inherit' });
    if (b.status !== 0) throw new Error('npm run build failed');
  }
  const workdir = path.resolve(opts.workdir);
  prepareWorkdir(workdir);
  const shimDir = makeShim();
  let rec;
  try {
    rec = await record(workdir, shimDir);
    verify(rec.text, workdir, shimDir);
  } finally {
    fs.rmSync(shimDir, { recursive: true, force: true });
    fs.rmSync(workdir, { recursive: true, force: true });
  }

  const castPath = path.join(REPO, 'assets/demo.cast');
  const header = { version: 2, width: COLS, height: ROWS, title: 'ci-brake demo', env: { TERM: 'xterm-256color', SHELL: '/bin/bash' } };
  const lines = [JSON.stringify(header), ...rec.events.map(([t, d]) => JSON.stringify([t, 'o', d]))];
  fs.writeFileSync(castPath, lines.join('\n') + '\n');
  console.log(`wrote ${path.relative(REPO, castPath)}: ${rec.duration.toFixed(1)} s, ${COLS}x${ROWS}`);

  if (opts['no-gif']) return;
  const agg = findAgg(opts.agg);
  if (!agg) {
    console.log('agg not found: pass --agg <path> or set AGG to render assets/demo.gif (see scripts/demo/README.md)');
    return;
  }
  const gifPath = path.join(REPO, 'assets/demo.gif');
  const r = spawnSync(
    agg,
    [
      '--quiet',
      '--font-family', 'DejaVu Sans Mono',
      '--font-size', '16',
      '--line-height', '1.35',
      '--theme', 'github-dark',
      '--idle-time-limit', '8',
      '--last-frame-duration', '3',
      '--fps-cap', '15',
      castPath,
      gifPath,
    ],
    { stdio: 'inherit' },
  );
  if (r.status !== 0) throw new Error('agg failed');
  console.log(`wrote ${path.relative(REPO, gifPath)}: ${(fs.statSync(gifPath).size / 1024).toFixed(0)} KiB`);
}

main().catch((e) => {
  console.error(`record: ${e.message}`);
  process.exit(1);
});
