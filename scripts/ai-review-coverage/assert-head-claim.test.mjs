import { describe, expect, it, vi } from 'vitest';
import { assertHeadClaim } from './assert-head-claim.mjs';

const SHA = 'a'.repeat(40);
const env = { PR_NUMBER: '57', REPOSITORY: 'org/repo', VERIFIED_HEAD: SHA, RUN_ID: '3', RUN_ATTEMPT: '1', GH_TOKEN: 'fixture-token' };
const bot = { login: 'github-actions[bot]', type: 'Bot' };
const comment = { user: bot, body: `<!-- cos-council-head-v1 pr=57 head=${SHA} run=3 -->\ntext` };
const pr = { state: 'open', draft: false, head: { sha: SHA } };
const response = (body, status = 200) => ({ ok: status === 200, status, json: async () => body });
const fixture = (value = pr, comments = [comment]) => vi.fn(async (url) =>
  response(url.endsWith('/pulls/57') ? value : comments),
);

describe('binding the reusable council to its spent head', () => {
  it('accepts the unique bot claim for this run', async () => {
    await expect(assertHeadClaim({ env, fetchImpl: fixture() })).resolves.toBeUndefined();
  });

  it.each([
    ['changed head', { ...pr, head: { sha: 'b'.repeat(40) } }],
    ['draft', { ...pr, draft: true }],
    ['closed', { ...pr, state: 'closed' }],
  ])('refuses a %s before reading claims', async (_, value) => {
    const fetchImpl = fixture(value);
    await expect(assertHeadClaim({ env, fetchImpl })).rejects.toThrow('no longer open, ready and current');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['missing claim', []],
    ['duplicate claim', [comment, comment]],
    ['another run', [{ ...comment, body: comment.body.replace('run=3', 'run=4') }]],
    ['human marker', [{ ...comment, user: { login: 'person', type: 'User' } }]],
  ])('refuses a %s', async (_, comments) => {
    await expect(assertHeadClaim({ env, fetchImpl: fixture(pr, comments) })).rejects.toThrow('unique council claim');
  });

  it('reads claims after the first comments page', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(response(pr))
      .mockResolvedValueOnce(response(Array.from({ length: 100 }, () => ({}))))
      .mockResolvedValueOnce(response([comment]));
    await expect(assertHeadClaim({ env, fetchImpl })).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('refuses a rerun without opening the API', async () => {
    const fetchImpl = fixture();
    await expect(assertHeadClaim({ env: { ...env, RUN_ATTEMPT: '2' }, fetchImpl })).rejects.toThrow('first-attempt');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('fails closed if GitHub refuses the read', async () => {
    await expect(assertHeadClaim({ env, fetchImpl: async () => response({}, 403) })).rejects.toThrow('HTTP 403');
  });
});
