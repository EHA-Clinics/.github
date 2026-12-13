import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';
import { COMMENTS_PER_PAGE, COMMENT_PAGES_MAX, MAX_SKIPS_PER_RECORD, RECORD_MAX_AGE_MS,
  decideCouncilRecord, fetchReusePull, policyFingerprint, recordBody, reusedCouncilRecord, runGate, runRecord } from './council-repeat-gate.mjs';
import { bucketReviewRecords, evaluate } from './assert-review-coverage.mjs';
import { buildCoverage } from './measure-review-coverage.mjs';
import { ELEK_REF_VERIFIED } from './elek-prompt-budget.mjs';

const REPO = 'example/repo';
const HEAD = '1'.repeat(40);
const BASE = '2'.repeat(40);
const SHA = '3'.repeat(40);
const NOW = Date.parse('2026-11-28T10:00:00Z');
const BOT = { login: 'github-actions[bot]', type: 'Bot' };
const PR = { number: 42, state: 'open', head: { sha: HEAD, repo: { full_name: REPO } }, base: { ref: 'main', sha: BASE } };
const env = {
  GH_TOKEN: 'fixture', REPOSITORY: REPO, PR_NUMBER: '42', RUN_ID: '101', WORKFLOW_SHA: SHA,
  GITHUB_REPOSITORY: REPO, GITHUB_EVENT_NAME: 'issue_comment', GITHUB_RUN_ID: '101', GITHUB_RUN_ATTEMPT: '1',
  VERIFIED_HEAD: HEAD, DEFAULT_BRANCH: 'main', CALLER_WORKFLOW_REF: `${REPO}/.github/workflows/ai-review-on-demand.yml@refs/heads/main`,
  WORKFLOW_REPOSITORY: 'EHA-Clinics/.github',
  WORKFLOW_INPUTS: '{"review_strategy":"council","max_turns":40}',
  EVENT_NAME: 'issue_comment', EVENT_ACTION: 'created', COMMENT_ASSOCIATION: 'MEMBER',
  COMMENT_BODY: '@ai-review', TRIGGER_PHRASE: '@ai-review',
};
const POLICY = policyFingerprint(SHA, env.WORKFLOW_INPUTS);
const COMMENT = {
  id: 300, user: BOT, updated_at: '2026-11-28T09:50:00Z',
  body: recordBody({ head: HEAD, base: 'main', baseSha: BASE, policy: POLICY, run: '100' }),
};
const LINK = 'https://github.com/example/repo/pull/42#issuecomment-300';

const PROOF = { repository: REPO, number: 42, head: HEAD, base: 'main', baseSha: BASE, run: '100', policy: POLICY, url: LINK };
const RUN = {
  id: 100, status: 'completed', conclusion: 'success', event: 'issue_comment', head_branch: 'main',
  head_sha: SHA, path: '.github/workflows/ai-review-on-demand.yml', run_attempt: 1,
  repository: { id: 401, full_name: REPO }, head_repository: { id: 401, full_name: REPO },
  referenced_workflows: [{ path: `EHA-Clinics/.github/.github/workflows/ai-code-review.yml@${SHA}`, sha: SHA }],
  pull_requests: [], created_at: '2026-11-28T09:45:00Z',
};
const ARTIFACTS = { total_count: 1, artifacts: [{
  id: 450, name: 'ai-review-coverage', expired: false, size_in_bytes: 1000,
  workflow_run: { id: 100, head_sha: SHA, head_branch: 'main', repository_id: 401, head_repository_id: 401 },
}] };

function coverage(runId = '100') {
  const diffText = readFileSync(new URL('./fixtures/small-complete.diff', import.meta.url), 'utf8');
  const modelRuns = ['risk', 'design', 'tests', 'operations'].map((lensId) => (
    { role: 'reviewer', lensId, modelLabel: 'openrouter/test/example', conclusion: 'success' }
  ));
  modelRuns.push({ role: 'validator', lensId: 'validator', modelLabel: 'openrouter/test/example', conclusion: 'success' });
  return buildCoverage({
    diffText,
    context: { headShaGit: HEAD, headShaEvent: HEAD, baseRef: 'main', baseShaGit: BASE,
      changedFilesApi: 2, actor: 'reviewer', eventName: 'issue_comment' },
    env: {
      ...env, GITHUB_RUN_ID: runId, ELEK_REF: ELEK_REF_VERIFIED, REVIEW_INPUT_TOKENS: '83000',
      REQUESTED_STRATEGY: 'council', COUNCIL_MAX_DEGRADED: '1',
      REVIEW_SUMMARY_JSON: JSON.stringify({
        entity: { diffSource: 'remote', reviewedHeadSha: HEAD, reviewedBaseSha: BASE },
        review: { executedStrategy: 'council' }, run: { conclusion: 'success' },
        councilPolicy: { status: 'healthy', effectiveMaxDegradedLenses: 1, configuredMaxDegradedLenses: 1 },
        modelRuns,
      }),
    },
  });
}

function api({ pr = PR, latest = pr, comments = [COMMENT], pages, fail = false, run = RUN,
  artifacts = ARTIFACTS, artifact, downloadFails = false, liveBase = BASE, latestBase = liveBase,
  refResponse, refError } = {}) {
  const requests = [];
  let pulls = 0;
  let refs = 0;
  return {
    requests,
    readArtifact: async () => {
      if (downloadFails) throw new Error('fixture cannot read the archive');
      return artifact ?? coverage();
    },
    fetchImpl: async (url, request) => {
      requests.push({ url, ...request });
      if (fail) return { ok: false, status: 403 };
      if (url.includes('/pulls/')) return { ok: true, json: async () => pulls++ === 0 ? pr : latest };
      if (url.includes('/git/ref/heads/')) {
        const ref = decodeURIComponent(url.split('/git/ref/heads/')[1]);
        const sha = refs++ === 0 ? liveBase : latestBase;
        return { ok: !refError, status: refError ?? 200, json: async () => refResponse ?? {
          ref: `refs/heads/${ref}`, object: { type: 'commit', sha },
        } };
      }
      if (url.endsWith('/actions/runs/100')) return { ok: Boolean(run), status: run ? 200 : 404, json: async () => run };
      if (url.includes('/actions/runs/100/artifacts')) return { ok: true, json: async () => artifacts };
      if (request.method) return { ok: true, json: async () => ({}) };
      const page = Number(new URL(url).searchParams.get('page'));
      return { ok: true, json: async () => pages ? pages[page - 1] ?? [] : comments };
    },
  };
}

describe('shared repeat gate', () => {
  it('links a trusted complete record on the same revisions and workflow policy', async () => {
    const result = await runGate({ env, ...api(), now: () => NOW });
    expect(result).toMatchObject({ skip: true, matched: { head: HEAD, baseSha: BASE, url: LINK } });
    expect(policyFingerprint(SHA, '{"max_turns":40,"review_strategy":"council"}')).toBe(POLICY);
  });

  it.each([
    ['first council', { comments: [] }, {}],
    ['closed PR', { pr: { ...PR, state: 'closed' } }, {}],
    ['wrong Actions run', { run: null }, {}],
    ['wrong caller workflow', { run: { ...RUN, path: '.github/workflows/something-else.yml' } }, {}],
    ['wrong caller branch', { run: { ...RUN, head_branch: 'topic' } }, {}],
    ['wrong reused workflow', { run: { ...RUN, referenced_workflows: [] } }, {}],
    ['wrong reusable SHA', { run: { ...RUN, referenced_workflows: [{ ...RUN.referenced_workflows[0], sha: BASE }] } }, {}],
    ['failed Actions run', { run: { ...RUN, conclusion: 'failure' } }, {}],
    ['wrong run event', { run: { ...RUN, event: 'pull_request' } }, {}],
    ['wrong associated head', { run: { ...RUN, pull_requests: [{ ...PR, head: { sha: BASE } }] } }, {}],
    ['artifact is missing', { artifacts: { total_count: 0, artifacts: [] } }, {}],
    ['artifact cannot be read', { downloadFails: true }, {}],
    ['wrong record attempt', { run: { ...RUN, run_attempt: 2 } }, {}],
    ['old run with a recently edited marker', { run: { ...RUN, created_at: '2026-01-01T00:00:00Z' } }, {}],
    ['artifact from a different caller revision', { artifacts: { total_count: 1, artifacts: [
      { ...ARTIFACTS.artifacts[0], workflow_run: { ...ARTIFACTS.artifacts[0].workflow_run, head_sha: BASE } },
    ] } }, {}],
    ['late base-ref change', { latest: { ...PR, base: { ...PR.base, ref: 'other' } } }, {}],
    ['late head change', { latest: { ...PR, head: { ...PR.head, sha: SHA } } }, {}],
    ['push', { pr: { ...PR, head: { ...PR.head, sha: SHA } } }, {}],
    ['new base tip while REST lags', { liveBase: SHA }, {}],
    ['base moves during evidence verification', { latestBase: SHA }, {}],
    ['unavailable base tip', { refError: 403 }, {}],
    ['malformed base SHA', { refResponse: { ref: 'refs/heads/main', object: { type: 'commit', sha: 'bad' } } }, {}],
    ['non-commit base target', { refResponse: { ref: 'refs/heads/main', object: { type: 'tag', sha: BASE } } }, {}],
    ['wrong returned base ref', { refResponse: { ref: 'refs/heads/other', object: { type: 'commit', sha: BASE } } }, {}],
    ['fork', { pr: { ...PR, head: { ...PR.head, repo: { full_name: 'other/repo' } } } }, {}],
    ['human-copied marker', { comments: [{ ...COMMENT, user: { login: 'human', type: 'User' } }] }, {}],
    ['newer tracking run', { comments: [COMMENT, { user: BOT, body: '<!-- elek-bot:lane:x --> https://github.com/example/repo/actions/runs/101' }] }, {}],
    ['duplicate records', { comments: [COMMENT, { ...COMMENT, id: 301 }] }, {}],
    ['failed read', { fail: true }, {}],
    ['re-run', {}, { RUN_ID: '100' }],
    ['custom instruction', {}, { COMMENT_BODY: '@ai-review focus on api' }],
    ['untrusted commenter', {}, { COMMENT_ASSOCIATION: 'NONE' }],
    ['edited comment', {}, { EVENT_ACTION: 'edited' }],
    ['push event', {}, { EVENT_NAME: 'pull_request' }],
    ['policy change', {}, { WORKFLOW_INPUTS: '{"review_strategy":"council","max_turns":60}' }],
  ])('runs a review for %s', async (_, options, overrides) => {
    expect((await runGate({ env: { ...env, ...overrides }, ...api(options), now: () => NOW })).skip).toBe(false);
  });

  it('reuses a record on the live base despite a stale REST base SHA', async () => {
    const pr = { ...PR, base: { ...PR.base, sha: SHA } };
    const remote = api({ pr });
    expect(await runGate({ env, ...remote, now: () => NOW })).toMatchObject({ skip: true });
    expect(remote.requests.filter(({ url }) => url.endsWith('/git/ref/heads/main'))).toHaveLength(2);
  });

  it('publishes the reviewed live base despite a stale REST base SHA', async () => {
    const pr = { ...PR, base: { ...PR.base, sha: SHA } };
    const remote = api({ pr, comments: [] });
    const result = await runRecord({ env: { ...env, REVIEW_RESULT: 'success', COVERAGE_JSON: JSON.stringify(coverage('101')) }, ...remote });
    expect(result).toMatchObject({ code: 0, message: expect.stringContaining('published the council record') });
    expect(JSON.parse(remote.requests.at(-1).body).body).toContain(`base_sha=${BASE}`);
  });

  it.each([{ liveBase: SHA }, { refError: 404 }])('clears rather than publishing when the reviewed base cannot be proved (%j)', async (options) => {
    const remote = api(options);
    await runRecord({ env: { ...env, REVIEW_RESULT: 'success', COVERAGE_JSON: JSON.stringify(coverage('101')) }, ...remote });
    expect(remote.requests.at(-1).method).toBe('PATCH');
    expect(JSON.parse(remote.requests.at(-1).body).body).toContain('cleared -->');
  });

  it('writes only fresh complete evidence and clears an older record after a failed review', async () => {
    const complete = coverage('101');
    expect(complete.verdict, JSON.stringify(complete.unknown_reasons)).toBe('COMPLETE');
    const input = { reviewResult: 'success', record: complete, pr: PR, currentBaseSha: BASE, policy: POLICY, runId: '101',
      attempt: 1, repository: REPO, number: 42, plainRequest: true };
    expect(decideCouncilRecord(input)).toMatchObject({ action: 'publish', baseSha: BASE, policy: POLICY });
    expect(decideCouncilRecord({ ...input, record: { ...complete, verdict: 'PARTIAL_NON_SOURCE' } }).action).toBe('clear');
    expect(decideCouncilRecord({ ...input, currentBaseSha: SHA }).action).toBe('clear');
    const update = api();
    await runRecord({ env: { ...env, REVIEW_RESULT: 'success', COVERAGE_JSON: JSON.stringify(complete) }, ...update });
    expect(JSON.parse(update.requests.at(-1).body).body).toContain('run=101 verdict=COMPLETE');
    await runRecord({ env: { ...env, REVIEW_RESULT: 'failure' }, ...update });
    expect(update.requests.at(-1).method).toBe('PATCH');
    expect(JSON.parse(update.requests.at(-1).body).body).toContain('cleared -->');
  });

  it('rejects forged pointers to unrelated coverage output', async () => {
    const complete = coverage();
    for (const artifact of [
      { ...complete, refs: { ...complete.refs, reviewed_head_sha: SHA } },
      { ...complete, refs: { ...complete.refs, reviewed_base_sha: SHA } },
      { ...complete, council_identity: { ...complete.council_identity, number: 43 } },
      { ...complete, council_identity: { ...complete.council_identity, policy: 'f'.repeat(64) } },
      { ...complete, verdict: 'PARTIAL_SOURCE' },
    ]) {
      expect((await runGate({ env, ...api({ artifact }), now: () => NOW })).skip).toBe(false);
    }
  });

  it('reads only coverage.json from the bounded Actions artifact archive', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'council-archive-'));
    const oldPath = process.env.PATH;
    const oldArchive = process.env.COUNCIL_TEST_ARCHIVE;
    try {
      const archive = join(dir, 'fixture.zip');
      const fakeGh = join(dir, 'gh');
      writeFileSync(fakeGh, '#!/bin/sh\n[ "$*" = "api repos/example/repo/actions/artifacts/450/zip" ] || exit 3\ncat "$COUNCIL_TEST_ARCHIVE"\n', { mode: 0o700 });
      process.env.PATH = `${dir}:${oldPath}`;
      process.env.COUNCIL_TEST_ARCHIVE = archive;
      for (const name of ['coverage.json', 'other.json']) {
        const zipped = spawnSync('python3', ['-I', '-c',
          'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1], "w"); z.writestr(sys.argv[2], sys.stdin.buffer.read()); z.close()',
          archive, name], { input: JSON.stringify(coverage()), encoding: 'utf8' });
        expect(zipped.status, zipped.stderr).toBe(0);
        const { fetchImpl } = api();
        expect((await runGate({ env, fetchImpl, now: () => NOW })).skip).toBe(name === 'coverage.json');
      }
    } finally {
      if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
      if (oldArchive === undefined) delete process.env.COUNCIL_TEST_ARCHIVE; else process.env.COUNCIL_TEST_ARCHIVE = oldArchive;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a full final page without trusting its apparent record', async () => {
    const page = [COMMENT, ...Array.from({ length: COMMENTS_PER_PAGE - 1 }, () => ({ body: 'ordinary' }))];
    const remote = api({ pages: Array.from({ length: COMMENT_PAGES_MAX }, () => page) });
    expect((await runGate({ env, ...remote, now: () => NOW })).skip).toBe(false);
    expect(remote.requests.filter((request) => request.url.includes('/comments?'))).toHaveLength(COMMENT_PAGES_MAX);
    expect(remote.requests.some((request) => request.url.includes('/actions/runs/'))).toBe(false);
  });

  it.each([0, 1])('applies the age ceiling at the boundary plus %i ms', async (extra) => {
    const created_at = new Date(NOW - RECORD_MAX_AGE_MS - extra).toISOString();
    const comments = [{ ...COMMENT, updated_at: created_at }];
    expect((await runGate({ env, ...api({ comments, run: { ...RUN, created_at } }), now: () => NOW })).skip).toBe(extra === 0);
  });

  it.each([0, 1])('applies the repeat-request ceiling at the boundary plus %i requests', async (extra) => {
    const comments = [COMMENT, ...Array.from({ length: MAX_SKIPS_PER_RECORD + extra },
      () => ({ body: '@ai-review', created_at: new Date(NOW).toISOString() }))];
    expect((await runGate({ env, ...api({ comments }), now: () => NOW })).skip).toBe(extra === 0);
  });

  it('reports a green reuse only while its live base and head still match', async () => {
    const context = { ...env, REPEAT_PROOF: JSON.stringify(PROOF) };
    const coverage = reusedCouncilRecord(PROOF);
    const coverageRaw = JSON.stringify(coverage);
    const pr = { ...PR, base: { ...PR.base, sha: SHA } };
    const remote = api({ pr });
    const live = await fetchReusePull(PROOF, context, remote.fetchImpl);
    const vote = evaluate({ reviewResult: 'success', coverageRaw, ...live, env: context });
    expect(bucketReviewRecords([coverage])).toEqual({ real: [], declined: [coverage], unknown: [] });
    expect(vote).toMatchObject({ exitCode: 0, verdict: 'REUSED' });
    expect(vote.summary.join('\n')).toContain(LINK);
    for (const invalid of [
      { reviewResult: 'failure' },
      { env: { ...context, PR_NUMBER: '43' } },
      { env: { ...context, REPEAT_PROOF: '' } },
      { reusePr: null },
      { currentBaseSha: SHA },
      { currentBaseSha: undefined },
      { reusePr: { ...PR, base: { ...PR.base, ref: 'other' } } },
      { reusePr: { ...PR, head: { ...PR.head, sha: SHA } } },
      { env: { ...context, WORKFLOW_INPUTS: '{}' } },
      { coverageRaw: '' },
      { env: { ...context, GITHUB_EVENT_NAME: 'pull_request' } },
      { coverageRaw: '{}' },
    ]) {
      expect(evaluate({ reviewResult: 'success', coverageRaw, ...live, env: context, ...invalid }).exitCode).toBe(1);
    }
  });

  it('encodes the full base branch name when rereading reuse evidence', async () => {
    const pr = { ...PR, base: { ...PR.base, ref: 'releases/stable' } };
    const remote = api({ pr });
    expect(await fetchReusePull(PROOF, env, remote.fetchImpl)).toMatchObject({ reusePr: pr, currentBaseSha: BASE });
    expect(remote.requests.at(-1).url).toBe(`https://api.github.com/repos/${REPO}/git/ref/heads/releases%2Fstable`);
  });

  it('persists an accounted-for reuse under the regular coverage output', () => {
    const dir = mkdtempSync(join(tmpdir(), 'council-coverage-'));
    try {
      const output = join(dir, 'output');
      const result = spawnSync(process.execPath, [join(import.meta.dirname, 'measure-review-coverage.mjs')], {
        env: { ...process.env, ...env, GITHUB_OUTPUT: output, REPEAT_PROOF: JSON.stringify(PROOF) },
        encoding: 'utf8',
      });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(readFileSync(output, 'utf8').replace(/^coverage_json=/, ''))).toEqual(reusedCouncilRecord(PROOF));
      expect(bucketReviewRecords([reusedCouncilRecord({ ...PROOF, policy: undefined })]).unknown).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });


});

describe('shared OpenRouter ceilings', () => {
  const yaml = readFileSync(new URL('../../.github/workflows/ai-code-review.yml', import.meta.url), 'utf8');
  const step = yaml.split('      - name: Apply OpenRouter price ceilings\n')[1].split('\n      - name:')[0];
  const run = step.split('        run: |\n')[1].split('\n').map((line) => line.slice(10)).join('\n');

  it('warns when a configured model has no rate or cap', () => {
    const dir = mkdtempSync(join(tmpdir(), 'council-policy-'));
    try {
      const result = spawnSync('bash', ['-c', run], { env: { ...process.env,
        GITHUB_OUTPUT: join(dir, 'output'), ROUTING_PREFERENCES: '',
        REVIEW_MODELS: 'openrouter/example/lens', VALIDATOR_MODEL: 'openrouter/example/synthesis',
        ADVISOR_MODEL: 'openrouter/example/audit', COST_RATES: 'openrouter/example/lens=1:2',
        OUTPUT_CAPS: '{"example/audit":4096}',
      }, encoding: 'utf8' });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('::warning::No configured OpenRouter output cap for openrouter/example/lens');
      expect(result.stdout).toContain('::warning::No configured cost rate for openrouter/example/audit');
      expect(result.stdout).toContain('::warning::No configured cost rate for openrouter/example/synthesis');
      expect(result.stdout).toContain('::warning::No configured OpenRouter output cap for openrouter/example/synthesis');
      expect(result.stdout).not.toContain('No configured cost rate for openrouter/example/lens');
      expect(result.stdout).not.toContain('No configured OpenRouter output cap for openrouter/example/audit');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['', { max_price: { prompt: 1.4, completion: 4.4 } }],
    ['{"ignore":["digitalocean"],"allow_fallbacks":true}',
      { ignore: ['digitalocean'], allow_fallbacks: true, max_price: { prompt: 1.4, completion: 4.4 } }],
    ['{"max_price":{"prompt":"0.75","completion":8,"request":0}}',
      { max_price: { prompt: 0.75, completion: 4.4, request: 0 } }],
    ['{"max_price":{"prompt":"unreadable"}}', null],
  ])('validates and bounds provider preferences %s', (input, expected) => {
    const dir = mkdtempSync(join(tmpdir(), 'council-routing-'));
    try {
      const output = join(dir, 'output');
      writeFileSync(output, '');
      const result = spawnSync('bash', ['-c', run], { env: { ...process.env, GITHUB_OUTPUT: output,
        ROUTING_PREFERENCES: input }, encoding: 'utf8' });
      const raw = readFileSync(output, 'utf8');
      if (!expected) {
        expect(result.status).not.toBe(0);
        expect(raw).toBe('');
      } else {
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(raw.replace(/^preferences=/, ''))).toEqual(expected);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
