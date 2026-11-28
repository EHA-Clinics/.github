import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';
import { decideCouncilRecord, policyFingerprint, recordBody, reusedCouncilRecord, runGate, runRecord } from './council-repeat-gate.mjs';
import { bucketReviewRecords, evaluate } from './assert-review-coverage.mjs';

const REPO = 'example/repo';
const HEAD = '1'.repeat(40);
const BASE = '2'.repeat(40);
const SHA = '3'.repeat(40);
const NOW = Date.parse('2026-11-28T10:00:00Z');
const BOT = { login: 'github-actions[bot]', type: 'Bot' };
const PR = { state: 'open', head: { sha: HEAD, repo: { full_name: REPO } }, base: { ref: 'main', sha: BASE } };
const env = {
  GH_TOKEN: 'fixture', REPOSITORY: REPO, PR_NUMBER: '42', RUN_ID: '101', WORKFLOW_SHA: SHA,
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

function api({ pr = PR, comments = [COMMENT], fail = false } = {}) {
  const requests = [];
  return {
    requests,
    fetchImpl: async (url, request) => {
      requests.push({ url, ...request });
      if (fail) return { ok: false, status: 403 };
      return { ok: true, json: async () => url.includes('/pulls/') ? pr : comments };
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
    ['push', { pr: { ...PR, head: { ...PR.head, sha: SHA } } }, {}],
    ['new base tip', { pr: { ...PR, base: { ...PR.base, sha: SHA } } }, {}],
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

  it('writes only fresh complete evidence and clears an older record after a failed review', async () => {
    const complete = {
      schema: 1, unknown_reasons: [], verdict: 'COMPLETE', strategy: { executed: 'council' }, review: { event: 'issue_comment' },
      models: { policy: { elek_status: 'healthy' }, rollup: { reviewer_lenses_failed: 0 } },
      refs: { reviewed_head_sha: HEAD, head_sha_git: HEAD, reviewed_base_sha: BASE,
        base_sha_git: BASE, base_ref: 'main', diff_source: 'remote' },
    };
    const input = { reviewResult: 'success', record: complete, pr: PR, policy: POLICY, runId: '101', plainRequest: true };
    expect(decideCouncilRecord(input)).toMatchObject({ action: 'publish', baseSha: BASE, policy: POLICY });
    expect(decideCouncilRecord({ ...input, record: { ...complete, verdict: 'PARTIAL_NON_SOURCE' } }).action).toBe('clear');
    expect(decideCouncilRecord({ ...input, pr: { ...PR, base: { ...PR.base, sha: SHA } } }).action).toBe('clear');
    const update = api();
    await runRecord({ env: { ...env, REVIEW_RESULT: 'success', COVERAGE_JSON: JSON.stringify(complete) }, ...update });
    expect(JSON.parse(update.requests.at(-1).body).body).toContain('run=101 verdict=COMPLETE');
    await runRecord({ env: { ...env, REVIEW_RESULT: 'failure' }, ...update });
    expect(update.requests.at(-1).method).toBe('PATCH');
    expect(JSON.parse(update.requests.at(-1).body).body).toContain('cleared -->');
  });

  it('reports a green reuse only for a successful unchanged-head decision with its PR link', () => {
    const context = { GITHUB_REPOSITORY: REPO, PR_NUMBER: '42', GITHUB_EVENT_NAME: 'issue_comment', REPEAT_RECORD_URL: LINK };
    const coverage = reusedCouncilRecord(LINK);
    const coverageRaw = JSON.stringify(coverage);
    const vote = evaluate({ reviewResult: 'success', coverageRaw, env: context });
    expect(bucketReviewRecords([coverage])).toEqual({ real: [], declined: [coverage], unknown: [] });
    expect(vote).toMatchObject({ exitCode: 0, verdict: 'REUSED' });
    expect(vote.summary.join('\n')).toContain(LINK);
    for (const invalid of [
      { reviewResult: 'failure' },
      { env: { ...context, PR_NUMBER: '43' } },
      { env: { ...context, REPEAT_RECORD_URL: '' } },
      { coverageRaw: '' },
      { env: { ...context, GITHUB_EVENT_NAME: 'pull_request' } },
      { coverageRaw: '{}' },
    ]) {
      expect(evaluate({ reviewResult: 'success', coverageRaw, env: context, ...invalid }).exitCode).toBe(1);
    }
  });

  it('persists an accounted-for reuse under the regular coverage output', () => {
    const dir = mkdtempSync(join(tmpdir(), 'council-coverage-'));
    try {
      const output = join(dir, 'output');
      const result = spawnSync(process.execPath, [join(import.meta.dirname, 'measure-review-coverage.mjs')], {
        env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_REPOSITORY: REPO, PR_NUMBER: '42',
          REPEAT_RECORD_URL: LINK, GITHUB_EVENT_NAME: 'issue_comment' },
        encoding: 'utf8',
      });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(readFileSync(output, 'utf8').replace(/^coverage_json=/, ''))).toEqual(reusedCouncilRecord(LINK));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([['same revisions', HEAD, BASE, true], ['late push', SHA, BASE, false], ['late base advance', HEAD, SHA, false]])(
    'rechecks the live PR before suppressing a paid review: %s', (_, head, base, allowed) => {
      const workflow = readFileSync(new URL('../../.github/workflows/ai-code-review.yml', import.meta.url), 'utf8');
      const step = workflow.split('      - name: Verify the completed council still applies\n')[1].split('\n      - name:')[0];
      const run = step.split('        run: |\n')[1];
      const dir = mkdtempSync(join(tmpdir(), 'council-reuse-'));
      try {
        const gh = join(dir, 'gh');
        const output = join(dir, 'output');
        writeFileSync(gh, `#!/bin/sh\nprintf '%s\\n' '${head} ${base} open'\n`, { mode: 0o700 });
        writeFileSync(output, '');
        const result = spawnSync('bash', ['-c', run], { env: { PATH: `${dir}:${process.env.PATH}`,
          GITHUB_OUTPUT: output, GITHUB_REPOSITORY: REPO, PR_NUMBER: '42', RECORD_URL: LINK,
          EXPECTED_HEAD: HEAD, EXPECTED_BASE: BASE }, encoding: 'utf8' });
        expect(result.status).toBe(0);
        expect(readFileSync(output, 'utf8')).toBe(allowed ? `record_url=${LINK}\n` : '');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('shared OpenRouter ceilings', () => {
  const yaml = readFileSync(new URL('../../.github/workflows/ai-code-review.yml', import.meta.url), 'utf8');
  const step = yaml.split('      - name: Apply OpenRouter price ceilings\n')[1].split('\n      - name:')[0];
  const run = step.split('        run: |\n')[1].split('\n').map((line) => line.slice(10)).join('\n');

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
