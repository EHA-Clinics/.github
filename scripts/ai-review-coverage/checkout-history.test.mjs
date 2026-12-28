/**
 * The council's checkout fetches two histories, not every branch.
 *
 * `fetch-depth: 0` made actions/checkout fetch all 786 branches of aiki: 43 minutes before a
 * 6-minute review (run 52278149902, 2026-12-28). These tests run the SHIPPED step against a
 * local origin and hold it to what elek and the coverage gate read: origin/<base>,
 * origin/<head> and HEAD, complete, and nothing that lets a wrong or partial tree through.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const WORKFLOW = join(dirname(fileURLToPath(import.meta.url)), '../../.github/workflows/ai-code-review.yml');
const STEP = 'Fetch base and head history';
const TOKEN = 'made-up-token-for-this-test';

const reviewJob = () => readFileSync(WORKFLOW, 'utf8').split('\n  review:\n')[1].split('\n  coverage-gate:\n')[0];

/** One named step of the review job, as text. */
function step(name) {
  const found = reviewJob().split(/\n(?= {6}- name: )/).filter((part) => part.startsWith(`      - name: ${name}\n`));
  expect(found, `exactly one step "${name}"`).toHaveLength(1);
  return found[0];
}

const script = () => step(STEP).split('\n        run: |\n')[1].split('\n')
  .filter((line) => line === '' || line.startsWith('          ')).map((line) => line.slice(10)).join('\n');

const dirs = [];
const servers = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.kill('SIGKILL');
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ENV = {
  PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
};

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: ENV });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** origin: main (3 commits), PR head (2 commits, from main's first), an unrelated branch, a tag. */
function world() {
  const root = mkdtempSync(join(tmpdir(), 'checkout-history-'));
  dirs.push(root);
  const origin = join(root, 'origin');
  mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  git(origin, 'config', 'uploadpack.allowReachableSHA1InWant', 'true');
  const commit = (file, body) => {
    writeFileSync(join(origin, file), body);
    git(origin, 'add', '-A');
    git(origin, 'commit', '-qm', file);
    return git(origin, 'rev-parse', 'HEAD');
  };
  const root1 = commit('a.txt', 'a\n');
  git(origin, 'checkout', '-qb', 'lane/feature');
  commit('b.txt', 'b\n');
  const head = commit('a.txt', 'a changed\n');
  git(origin, 'update-ref', 'refs/pull/42/head', head);
  git(origin, 'checkout', '-q', '-b', 'other/branch', root1);
  const other = commit('other.txt', 'o\n');
  git(origin, 'tag', 'v1', root1);
  git(origin, 'checkout', '-q', 'main');
  commit('c.txt', 'c\n');
  commit('d.txt', 'd\n');
  return { root, origin, head, other, commit };
}

/** The same origin over HTTP, for one user and token only, as GitHub serves a private repository. */
function privateOrigin(w, token) {
  const source = `
    const { createServer } = require('node:http');
    const { spawn } = require('node:child_process');
    const want = 'Basic ' + Buffer.from('x-access-token:' + process.env.WANT).toString('base64');
    createServer((req, res) => {
      if (req.headers.authorization !== want) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="t"' });
        return res.end();
      }
      const url = new URL(req.url, 'http://x');
      const cgi = spawn('git', ['http-backend'], { env: { ...process.env,
        GIT_PROJECT_ROOT: process.env.ROOT, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers['content-type'] || '',
        CONTENT_LENGTH: req.headers['content-length'] || '', HTTP_CONTENT_ENCODING: req.headers['content-encoding'] || '',
        GIT_PROTOCOL: req.headers['git-protocol'] || '' } });
      req.pipe(cgi.stdin);
      const out = [];
      cgi.stdout.on('data', (part) => out.push(part));
      cgi.on('close', () => {
        const all = Buffer.concat(out);
        const end = all.indexOf('\\r\\n\\r\\n');
        const headers = all.subarray(0, end).toString().split('\\r\\n').map((line) => line.split(': '));
        const status = headers.find(([name]) => name === 'Status');
        res.writeHead(status ? parseInt(status[1], 10) : 200, Object.fromEntries(headers.filter(([name]) => name !== 'Status')));
        res.end(all.subarray(end + 4));
      });
    }).listen(0, '127.0.0.1', function () { console.log(this.address().port); });`;
  const server = spawn(process.execPath, ['-e', source], { env: { ...ENV, ROOT: w.root, WANT: token } });
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.stdout.once('data', (port) => resolve(`http://127.0.0.1:${String(port).trim()}/origin`));
    server.once('exit', () => reject(new Error('the HTTP origin did not start')));
  });
}

/** What `Checkout PR` leaves behind: only the PR head, depth 1. Then the shipped step. */
function run(w, { base = 'main', head = 'lane/feature', live = w.head, apiFails = false, expected = w.head, url, depth = ['--depth=1'] } = {}) {
  const pr = { base: { ref: base }, head: { ref: head, sha: live } };
  const work = join(w.root, 'work');
  mkdirSync(work);
  git(work, 'init', '-q');
  git(work, 'remote', 'add', 'origin', `file://${w.origin}`);
  git(work, 'fetch', '-q', '--no-tags', ...depth, 'origin', '+refs/pull/42/head:refs/remotes/pull/42/head');
  git(work, 'checkout', '-q', '--detach', 'refs/remotes/pull/42/head');
  if (url) git(work, 'remote', 'set-url', 'origin', url);
  const bin = join(w.root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(w.root, 'pull.json'), JSON.stringify(pr));
  writeFileSync(join(bin, 'gh'), ['#!/usr/bin/env bash', apiFails ? 'exit 1' : '', `exec jq -r "\${@: -1}" "${join(w.root, 'pull.json')}"`].join('\n'));
  chmodSync(join(bin, 'gh'), 0o755);
  const r = spawnSync('bash', ['-c', script()], {
    cwd: work, encoding: 'utf8',
    env: { ...ENV, PATH: `${bin}:${ENV.PATH}`, GITHUB_REPOSITORY: 'o/r', PR_NUMBER: '42', GH_TOKEN: TOKEN, EXPECTED_SHA: expected },
  });
  return { status: r.status, log: `${r.stdout}${r.stderr}`, work };
}

describe('the shipped step fetches exactly what the review reads', () => {
  it('gives the same three-dot diff as a full clone, with complete history', () => {
    const w = world();
    const r = run(w);
    expect(r.log).not.toContain('::error::');
    expect(r.status).toBe(0);
    const full = join(w.root, 'full');
    git(w.root, 'clone', '-q', `file://${w.origin}`, full);
    const range = 'origin/main...origin/lane/feature';
    expect(git(r.work, 'diff', '--name-only', range)).toBe('a.txt\nb.txt');
    expect(git(r.work, 'diff', range)).toBe(git(full, 'diff', range));
    expect(git(r.work, 'rev-list', '--count', 'origin/main')).toBe('3');
    expect(git(r.work, 'rev-parse', '--is-shallow-repository')).toBe('false');
    expect(git(r.work, 'rev-parse', 'HEAD')).toBe(w.head);
  });

  it('fetches no other branch and no tag', () => {
    const w = world();
    const r = run(w);
    expect(git(r.work, 'for-each-ref', '--format=%(refname)').split('\n').sort()).toEqual([
      'refs/remotes/origin/lane/feature', 'refs/remotes/origin/main', 'refs/remotes/pull/42/head',
    ]);
    expect(spawnSync('git', ['cat-file', '-e', w.other], { cwd: r.work, env: ENV }).status).not.toBe(0);
  });

  it('works in a workspace that is complete already', () => {
    const w = world();
    const r = run(w, { depth: [] });
    expect(r.status).toBe(0);
    expect(git(r.work, 'rev-list', '--count', 'origin/main')).toBe('3');
  });

  it('works when the head branch is already deleted', () => {
    const w = world();
    git(w.origin, 'branch', '-qD', 'lane/feature');
    const r = run(w);
    expect(r.status).toBe(0);
    expect(git(r.work, 'rev-parse', 'origin/lane/feature')).toBe(w.head);
  });

  it('keeps the reviewed commit when somebody pushes right after the API read', () => {
    const w = world();
    git(w.origin, 'checkout', '-q', 'lane/feature');
    const later = w.commit('later.txt', 'l\n');
    git(w.origin, 'update-ref', 'refs/pull/42/head', later);
    git(w.origin, 'checkout', '-q', 'main');
    // Checkout took the new head; the step still pins origin/<head> to the verified one, and the
    // next step ("Assert the workspace is the reviewed head") refuses the workspace.
    const r = run(w);
    expect(r.status).toBe(0);
    expect(git(r.work, 'rev-parse', 'origin/lane/feature')).toBe(w.head);
    expect(git(r.work, 'rev-parse', 'HEAD')).toBe(later);
  });

  it('signs in to a private origin with the token, and leaves it in no git config and no output', async () => {
    const w = world();
    const r = run(w, { url: await privateOrigin(w, TOKEN) });
    expect(r.log).not.toContain('::error::');
    expect(r.status).toBe(0);
    expect(git(r.work, 'rev-list', '--count', 'origin/main')).toBe('3');
    expect(readFileSync(join(r.work, '.git/config'), 'utf8')).not.toMatch(/made-up-token|credential|extraheader/i);
    expect(r.log).not.toContain(TOKEN);
  });
});

describe('the shipped step fails loudly instead of reviewing a partial diff', () => {
  const ref = (base, head) => ({ base, head });

  it.each([
    ['the API read fails', { apiFails: true }],
    ['a branch name is missing', ref('main', null)],
    ['a branch name could be read as a second refspec', ref('main', 'x:refs/heads/main')],
    ['a branch name is a pattern', ref('*', 'lane/feature')],
  ])('%s', (_name, options) => {
    const r = run(world(), options);
    expect(r.status).toBe(1);
    expect(r.log).toMatch(/::error::Could not resolve the PR base and head branch names/);
  });

  it('the head moved after it was verified, and the base already took the old head in', () => {
    const w = world();
    git(w.origin, 'checkout', '-q', 'lane/feature');
    const live = w.commit('later.txt', 'l\n');
    git(w.origin, 'checkout', '-q', 'main');
    git(w.origin, 'merge', '-q', '--no-ff', '-m', 'takes the old head', w.head);
    const r = run(w, { live });
    expect(r.status).toBe(1);
    expect(r.log).toMatch(/::error::The PR head moved after it was verified/);
  });

  it('a private origin refuses the token', async () => {
    const w = world();
    const r = run(w, { url: await privateOrigin(w, 'another-token') });
    expect(r.status).not.toBe(0);
    expect(r.log).toMatch(/Authentication failed|could not read/i);
    expect(r.log).not.toContain(TOKEN);
  });

  it('the base branch is gone', () => {
    const r = run(world(), ref('no/such', 'lane/feature'));
    expect(r.status).not.toBe(0);
  });

  it('the reviewed commit does not exist', () => {
    const r = run(world(), { expected: 'f'.repeat(40) });
    expect(r.status).not.toBe(0);
  });

  it('base and head share no history', () => {
    const w = world();
    git(w.origin, 'checkout', '-q', '--orphan', 'lone');
    w.commit('lone.txt', 'l\n');
    git(w.origin, 'checkout', '-q', 'main');
    const r = run(w, ref('lone', 'lane/feature'));
    expect(r.status).toBe(1);
    expect(r.log).toMatch(/::error::Base and head history is incomplete/);
  });
});

describe('the step is wired where it can act', () => {
  it('runs right after the checkout and right before the head is asserted', () => {
    const names = [...reviewJob().matchAll(/^ {6}- name: (.+)$/gm)].map((match) => match[1]);
    const at = names.indexOf(STEP);
    expect(names.slice(at - 1, at + 2)).toEqual(['Checkout PR', STEP, 'Assert the workspace is the reviewed head']);
  });

  it('checks out only the head for a PR and full history otherwise, without credentials', () => {
    expect(step('Checkout PR')).toContain("\n          fetch-depth: ${{ steps.pr_head.outputs.sha != '' && 1 || 0 }}\n");
    expect(step('Checkout PR')).toContain('\n          persist-credentials: false\n');
  });

  it('interpolates no expression into the script body', () => {
    expect(script()).not.toContain('${{');
    expect(step(STEP)).toContain("\n        if: steps.pr_head.outputs.sha != ''\n");
  });
});
