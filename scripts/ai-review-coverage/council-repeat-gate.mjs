#!/usr/bin/env node
// Ported from eha_care scripts/ci/council-repeat-gate.mjs (EHAC-2844).
// Preserve the sticky record and latest-tracking-run checks. Bind the shared
// record to an exact base commit and workflow configuration as well as the head.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SHA40 = /^[0-9a-f]{40}$/;
// A git branch name as it can appear in the marker: no spaces and nothing that can end an HTML
// comment, so the template stays one exact line.
const BASE_REF = /^[A-Za-z0-9._/-]{1,200}$/;
const RUN_ID = /^[1-9][0-9]{0,19}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const COVERAGE_ARTIFACT = 'ai-review-coverage';
const MAX_ARTIFACT_BYTES = 1024 * 1024;
export const RECORD_AUTHOR = 'github-actions[bot]';
// The coverage artifact expires 90 days after its run; after that Review Evidence cannot use the
// council, so a record older than this never skips.
export const RECORD_MAX_AGE_MS = 80 * 24 * 60 * 60 * 1000;
// Periodically run a fresh review on unchanged PRs that get many repeat requests.
export const MAX_SKIPS_PER_RECORD = 40;
export const COMMENTS_PER_PAGE = 100;
export const COMMENT_PAGES_MAX = 10;
const ELEK_SIGNATURE = '<!-- elek-bot';
const ELEK_LANE = '<!-- elek-bot:lane:';
const ELEK_SUPERSEDED = '<!-- elek-bot:superseded -->';
// Distinct namespace so older caller-local gates cannot read or clear this record.
const MARKER_PREFIX = '<!-- ai-review-shared-council-record:v1';
// The record deliberately omits the trigger phrase.
export const CLEARED_BODY = [
  '**Council record:** no satisfied council is recorded for the current head of this pull request.',
  `${MARKER_PREFIX} cleared -->`,
].join('\n');

/** Where the reviewed head and diff source live in a coverage record (EHA-Clinics/.github e09be9b). */
export const RECORD_FIELDS = Object.freeze({ reviewedHead: 'reviewed_head_sha', diffSource: 'diff_source' });

export function recordBody({ head, base, baseSha, policy, run }) {
  return [
    `**Council record:** a complete council reviewed head \`${head.slice(0, 7)}\`. A repeat request for the same revisions and settings can reuse this review.`,
    `${MARKER_PREFIX} head=${head} base=${base} base_sha=${baseSha} policy=${policy} run=${run} verdict=COMPLETE -->`,
  ].join('\n');
}

export function parseRecordBody(body) {
  if (typeof body !== 'string') return null;
  if (body === CLEARED_BODY) return { kind: 'cleared' };
  const m = /^<!-- ai-review-shared-council-record:v1 head=([0-9a-f]{40}) base=(\S+) base_sha=([0-9a-f]{40}) policy=([0-9a-f]{64}) run=([0-9]+) verdict=COMPLETE -->$/m.exec(body);
  if (!m || !BASE_REF.test(m[2]) || !RUN_ID.test(m[5])) return null;
  const fields = { head: m[1], base: m[2], baseSha: m[3], policy: m[4], run: m[5] };
  return body === recordBody(fields) ? { kind: 'published', ...fields } : null;
}

export function policyFingerprint(workflowSha, rawInputs) {
  if (!SHA40.test(String(workflowSha ?? ''))) throw new Error('expected a pinned workflow SHA');
  const inputs = JSON.parse(rawInputs);
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) throw new Error('invalid workflow inputs');
  const fields = Object.keys(inputs).sort().map((key) => [key, inputs[key]]);
  return createHash('sha256').update(JSON.stringify([workflowSha, fields])).digest('hex');
}

/** @param {any} c */
const isBot = (c) => c?.user?.login === RECORD_AUTHOR && c?.user?.type === 'Bot';

/**
 * A record comment: the workflow bot's exact template, never inside an elek comment.
 * @param {any} c
 */
export function recordOf(c) {
  if (!isBot(c) || typeof c.body !== 'string' || c.body.includes(ELEK_SIGNATURE)) return null;
  return parseRecordBody(c.body);
}

/**
 * Whether this run publishes a council record or clears it. Publish only for a successful review
 * job whose coverage record is a healthy COMPLETE issue_comment council, reviewed on the measured
 * head (remote or head diff source) against the pull request's current base.
 */
export function decideCouncilRecord({ reviewResult, record, pr, currentBaseSha, policy, runId, attempt, repository, number, plainRequest }) {
  const prBase = pr?.base?.ref;
  const clear = (/** @type {string} */ reason) => ({ action: /** @type {const} */ ('clear'), reason });
  if (reviewResult !== 'success') return clear(`the council job result is ${String(reviewResult)}, not success`);
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return clear('the coverage record is missing or not an object');
  const r = /** @type {any} */ (record);
  if (!plainRequest || !matchesCouncilIdentity(r.council_identity, { repository, number, runId, attempt, policy })) {
    return clear('the coverage artifact does not bind this plain request and workflow policy');
  }
  if (r.schema !== 1) return clear(`the coverage record is schema ${String(r.schema)}, not 1`);
  if (r.verdict !== 'COMPLETE') return clear(`the coverage verdict is ${String(r.verdict)}, not COMPLETE`);
  if (!Array.isArray(r.unknown_reasons) || r.unknown_reasons.length !== 0) return clear('the coverage record carries unknown reasons');
  if (r.strategy?.executed !== 'council') return clear(`the executed strategy is ${String(r.strategy?.executed)}, not council`);
  if (r.review?.conclusion !== 'success') return clear('the coverage artifact does not report a successful review');
  if (r.review?.event !== 'issue_comment') return clear(`the record was made by a ${String(r.review?.event)} event, not issue_comment`);
  if (r.models?.policy?.elek_status !== 'healthy') return clear(`the council status is ${String(r.models?.policy?.elek_status)}, not healthy`);
  if (r.models?.rollup?.reviewer_lenses_failed !== 0) return clear(`${String(r.models?.rollup?.reviewer_lenses_failed)} reviewer lenses failed`);
  const refs = r.refs ?? {};
  const reviewed = refs[RECORD_FIELDS.reviewedHead];
  const source = refs[RECORD_FIELDS.diffSource];
  if (pr?.state !== 'open' || pr.head?.sha !== reviewed) return clear('the current head differs from the reviewed head');
  if (typeof currentBaseSha !== 'string' || !SHA40.test(currentBaseSha)) {
    return clear('the live base commit could not be verified');
  }
  if (refs.reviewed_base_sha !== currentBaseSha || refs.base_sha_git !== currentBaseSha) {
    return clear('the reviewed and measured base must equal the current base commit');
  }
  if (!SHA256.test(String(policy ?? ''))) return clear('the workflow policy was not verified');
  if (typeof reviewed !== 'string' || !SHA40.test(reviewed)) return clear('the record names no 40-hex reviewed head');
  if (reviewed !== refs.head_sha_git || reviewed !== refs.head_sha_event) {
    return clear('the reviewed head is not both the measured and event head');
  }
  if (source !== 'remote' && source !== 'head') return clear(`the diff source is ${String(source)}, not remote or head`);
  if (typeof prBase !== 'string' || !BASE_REF.test(prBase) || refs.base_ref !== prBase) {
    return clear(`the record is for base ${String(refs.base_ref)}, not the current base ${String(prBase)}`);
  }
  const run = String(runId ?? '');
  if (!RUN_ID.test(run)) return clear('the run id is not a number');
  return { action: 'publish', head: reviewed, base: prBase, baseSha: currentBaseSha, policy, run };
}

/**
 * Whether a council request on this pull request is skipped. Skip only when every binding holds;
 * everything else runs the council, naming why.
 * `runId` is this run's id: a re-run of the recorded council's own run keeps that id, and it must
 * run the council again (skipping it would leave the run's latest attempt with a skipped council
 * job, which Review Evidence rejects, so the re-run would erase the evidence it repeats).
 */
export function decideCouncilRepeat({ event, pr, currentBaseSha, comments, now, repository, runId, policy, number }) {
  const run = (/** @type {string} */ reason) => ({ skip: false, reason });
  if (event !== 'issue_comment') return run(`a ${String(event)} request is never skipped`);
  if (pr === null || typeof pr !== 'object' || pr.state !== 'open') return run('the pull request is not open');
  const head = pr.head?.sha;
  const base = pr.base?.ref;
  if (typeof head !== 'string' || !SHA40.test(head)) return run('the pull request head is not a 40-hex sha');
  if (!Array.isArray(comments)) return run('the comments could not be read');
  const records = comments.flatMap((c) => {
    const r = recordOf(c);
    return r === null ? [] : [{ comment: c, record: r }];
  });
  if (records.length === 0) {
    const copies = comments.some((c) => typeof c?.body === 'string' && c.body.includes(MARKER_PREFIX));
    return run(copies ? 'a council-record marker appears only in comments that are not the workflow bot exact record' : 'no council record');
  }
  // #4788 review 8: cleared records are ignored, so the record job heals extras by clearing them.
  // More than one published record, or a cleared record newer than the published one, runs the
  // council once; its record job then clears every extra.
  const published = records.filter((r) => r.record.kind === 'published');
  if (published.length === 0) return run('the council record is cleared');
  if (published.length > 1) return run(`${published.length} published council-record comments, not 1`);
  if (records.at(-1) !== published[0]) return run('a newer council record is cleared');
  const { comment } = published[0];
  const record = /** @type {{ kind: 'published', head: string, base: string, run: string }} */ (published[0].record);
  if (!RUN_ID.test(String(runId ?? ''))) return run('this run has no run id');
  if (String(runId) === record.run) return run('this run is a re-run of the recorded council, so it runs again');
  if (record.head !== head) return run(`the record is for head ${record.head.slice(0, 7)}, not the current head ${head.slice(0, 7)}`);
  if (record.base !== base || record.baseSha !== currentBaseSha) return run('the base revision changed');
  if (record.policy !== policy) return run('the workflow policy changed');
  if (!RUN_ID.test(String(comment.id)) || !RUN_ID.test(String(number))) return run('the record has no valid comment link');
  const at = Date.parse(String(comment.updated_at));
  if (!Number.isFinite(at)) return run('the record has no readable update time');
  if (at > now || now - at > RECORD_MAX_AGE_MS) return run('the record is older than 80 days');
  // Every council request since the record (this one included), whoever wrote it, case-insensitive
  // as the workflow's contains() is. An unreadable time counts, so a doubt runs the council.
  const requests = comments.filter((c) => {
    if (c === comment || typeof c?.body !== 'string' || !c.body.toLowerCase().includes('@ai-review')) return false;
    const t = Date.parse(String(c.created_at));
    return !Number.isFinite(t) || t > at;
  }).length;
  if (requests > MAX_SKIPS_PER_RECORD) return run(`${requests} council requests since the record, over the ${MAX_SKIPS_PER_RECORD} a record may skip`);
  // #4788 review 10: the record job runs after every council on both events and clears the record
  // for anything but a healthy COMPLETE issue_comment council, so the record is the source of
  // truth. One backstop stays, for a record job that failed to clear after a later council (owner
  // ruling: never skip after a failed council): every live elek tracking comment must link the
  // recorded run last. It reads only the run link elek writes into its footer, never the header;
  // with no live elek comment the record alone decides.
  const live = comments.filter(
    (c) => isBot(c) && typeof c.body === 'string' && c.body.includes(ELEK_LANE) && !c.body.includes(ELEK_SUPERSEDED),
  );
  for (const c of live) {
    const last = [...c.body.matchAll(/https:\/\/github\.com\/([^\s/]+\/[^\s/]+)\/actions\/runs\/([0-9]+)/g)].at(-1);
    if (last === undefined || last[1] !== repository) return run('a live elek tracking comment links no run of this repository');
    if (last[2] !== record.run) return run(`a live elek tracking comment links run ${last[2]}, a later council than the recorded run ${record.run}`);
  }
  return { skip: true, reason: 'a complete council is recorded for these revisions and settings',
    matched: { url: `https://github.com/${repository}/pull/${number}#issuecomment-${comment.id}`,
      repository, number, head, base, baseSha: currentBaseSha, policy, run: record.run } };
}

/**
 * A minimal GitHub REST client over fetch. Every non-2xx answer or unparseable body throws.
 * @param {{ token: string, apiUrl: string, repository: string, fetchImpl: typeof fetch }} o
 */
function client({ token, apiUrl, repository, fetchImpl, signal }) {
  const headers = { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' };
  /** @param {string} path @param {RequestInit} [init] */
  const call = async (path, init = {}) => {
    const res = await fetchImpl(`${apiUrl}/repos/${repository}/${path}`, {
      ...init,
      headers: { ...headers, ...(init.body ? { 'content-type': 'application/json' } : {}) },
      signal: signal ?? AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${path} answered HTTP ${res.status}`);
    return res.json();
  };
  return {
    pull: (/** @type {number} */ n) => call(`pulls/${n}`),
    // The pull endpoint's base SHA can lag behind the actual branch tip.
    async baseSha(/** @type {unknown} */ ref) {
      if (typeof ref !== 'string' || !BASE_REF.test(ref)) throw new Error('the pull request has no valid base branch');
      const live = await call(`git/ref/heads/${encodeURIComponent(ref)}`);
      if (live?.ref !== `refs/heads/${ref}` || live.object?.type !== 'commit' ||
          typeof live.object.sha !== 'string' || !SHA40.test(live.object.sha)) {
        throw new Error('the base ref did not resolve to a commit');
      }
      return live.object.sha;
    },
    run: (id) => call(`actions/runs/${id}`),
    artifacts: (id) => call(`actions/runs/${id}/artifacts?per_page=100`),
    /** All conversation comments, 100 per page; a full last page at the ceiling throws. */
    async comments(/** @type {number} */ n) {
      /** @type {any[]} */
      const all = [];
      for (let page = 1; page <= COMMENT_PAGES_MAX; page++) {
        const rows = await call(`issues/${n}/comments?per_page=${COMMENTS_PER_PAGE}&page=${page}`);
        if (!Array.isArray(rows)) throw new Error(`the comments page ${page} is not a list`);
        all.push(...rows);
        if (rows.length < COMMENTS_PER_PAGE) return all;
      }
      throw new Error(`the pull request has at least ${COMMENT_PAGES_MAX * COMMENTS_PER_PAGE} comments, the read ceiling`);
    },
    create: (/** @type {number} */ n, /** @type {string} */ body) => call(`issues/${n}/comments`, { method: 'POST', body: JSON.stringify({ body }) }),
    update: (/** @type {number} */ id, /** @type {string} */ body) => call(`issues/comments/${id}`, { method: 'PATCH', body: JSON.stringify({ body }) }),
  };
}

function plainCouncilRequest(env) {
  return env.EVENT_NAME === 'issue_comment' && env.EVENT_ACTION === 'created' &&
    env.TRIGGER_PHRASE?.toLowerCase() === '@ai-review' && env.COMMENT_BODY?.trim().toLowerCase() === '@ai-review';
}

function trustedRequest(env) {
  return !env.EVENT_NAME?.includes('comment') ||
    ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(env.COMMENT_ASSOCIATION);
}

function sameRepository(pr, repository) {
  return pr?.head?.repo?.full_name?.toLowerCase() === repository.toLowerCase();
}

export const REUSED_COUNCIL_REASON = 'complete_council_reused';

function positiveNumber(value) {
  return (typeof value === 'string' || typeof value === 'number') &&
    RUN_ID.test(String(value)) && Number.isSafeInteger(Number(value));
}

export function repeatLink(value, repository, number) {
  if (typeof value !== 'string') return null;
  const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]{0,19})#issuecomment-[1-9][0-9]{0,19}$/.exec(value);
  return match && match[1] === repository && match[2] === String(number) ? value : null;
}

export function parseReuseProof(raw) {
  let proof;
  try { proof = JSON.parse(raw); } catch { return null; }
  if (!proof || !positiveNumber(proof.number) || !repeatLink(proof.url, proof.repository, proof.number) ||
      ![proof.head, proof.baseSha].every((sha) => typeof sha === 'string' && SHA40.test(sha)) ||
      typeof proof.base !== 'string' || !BASE_REF.test(proof.base) ||
      typeof proof.policy !== 'string' || !SHA256.test(proof.policy) || !positiveNumber(proof.run)) return null;
  const { repository, number, head, base, baseSha, run, policy, url } = proof;
  return { repository, number: Number(number), head, base, baseSha, run: String(run), policy, url };
}

export function verifiedReuseInput(env) {
  if (env.GITHUB_EVENT_NAME !== 'issue_comment' || !positiveNumber(env.GITHUB_RUN_ID)) return null;
  const proof = parseReuseProof(env.REPEAT_PROOF);
  if (!proof || proof.repository !== env.GITHUB_REPOSITORY || String(proof.number) !== env.PR_NUMBER ||
      proof.run === env.GITHUB_RUN_ID) return null;
  try {
    return proof.policy === policyFingerprint(env.WORKFLOW_SHA, env.WORKFLOW_INPUTS) ? proof : null;
  } catch {
    return null;
  }
}

export function reuseMatchesPull(proof, pr, currentBaseSha) {
  return pr?.number === proof.number && pr.state === 'open' && sameRepository(pr, proof.repository) &&
    pr.head?.sha === proof.head && pr.base?.ref === proof.base && currentBaseSha === proof.baseSha;
}

export function reusedCouncilRecord(proof) {
  return { schema: 1, verdict: 'NOT_REVIEWED',
    not_reviewed: { reason: REUSED_COUNCIL_REASON, record_url: proof.url }, repeat: proof };
}

export function isReusedCouncilRecord(record) {
  const proof = parseReuseProof(JSON.stringify(record?.repeat));
  return proof !== null && record?.schema === 1 && record.verdict === 'NOT_REVIEWED' &&
    record.not_reviewed?.reason === REUSED_COUNCIL_REASON && record.not_reviewed.record_url === proof.url;
}

export function councilArtifactIdentity(env) {
  if (!plainCouncilRequest(env) || !trustedRequest(env) || !positiveNumber(env.PR_NUMBER) ||
      !positiveNumber(env.GITHUB_RUN_ID) || !positiveNumber(env.GITHUB_RUN_ATTEMPT) || !env.GITHUB_REPOSITORY) {
    return null;
  }
  try {
    return { repository: env.GITHUB_REPOSITORY, number: Number(env.PR_NUMBER), run: env.GITHUB_RUN_ID,
      attempt: Number(env.GITHUB_RUN_ATTEMPT), policy: policyFingerprint(env.WORKFLOW_SHA, env.WORKFLOW_INPUTS) };
  } catch {
    return null;
  }
}

function matchesCouncilIdentity(identity, { repository, number, runId, attempt, policy }) {
  return Boolean(identity) && identity.repository === repository && identity.number === number &&
    identity.run === String(runId) && positiveNumber(attempt) && identity.attempt === Number(attempt) &&
    identity.policy === policy;
}

export async function fetchReusePull(proof, env, fetchImpl = fetch) {
  const api = client({ token: String(env.GITHUB_TOKEN ?? ''), apiUrl: env.GITHUB_API_URL ?? 'https://api.github.com',
    repository: proof.repository, fetchImpl, signal: AbortSignal.timeout(10_000) });
  const reusePr = await api.pull(proof.number);
  return { reusePr, currentBaseSha: await api.baseSha(reusePr?.base?.ref) };
}

// The bounded archive is never extracted to disk. Read exactly one expected member.
function readCoverageArtifact({ repository, artifactId, env }) {
  const zip = execFileSync('gh', ['api', `repos/${repository}/actions/artifacts/${artifactId}/zip`], {
    env: { ...process.env, GH_TOKEN: env.GH_TOKEN }, timeout: 8000, maxBuffer: MAX_ARTIFACT_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const raw = execFileSync('python3', ['-I', '-c', [
    'import io, sys, zipfile',
    'archive = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))',
    'entry, = archive.infolist()',
    "if entry.filename != 'coverage.json' or entry.file_size > 1024 * 1024: sys.exit(3)",
    'sys.stdout.buffer.write(archive.read(entry))',
  ].join('\n')], { input: zip, timeout: 2000, maxBuffer: MAX_ARTIFACT_BYTES, stdio: ['pipe', 'pipe', 'pipe'] });
  return JSON.parse(raw.toString('utf8'));
}

async function verifyRecordedCouncil(api, proof, pr, currentBaseSha, env, readArtifact, now) {
  const run = await api.run(proof.run);
  const defaultRef = `@refs/heads/${env.DEFAULT_BRANCH}`;
  const callerPrefix = `${proof.repository}/`;
  const callerRef = String(env.CALLER_WORKFLOW_REF ?? '');
  const callerPath = callerRef.slice(callerPrefix.length, -defaultRef.length);
  if (!BASE_REF.test(String(env.DEFAULT_BRANCH ?? '')) ||
      !callerRef.startsWith(callerPrefix) || !callerRef.endsWith(defaultRef) ||
      !/^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/.test(callerPath) ||
      String(run?.id) !== proof.run || run.status !== 'completed' || run.conclusion !== 'success' ||
      run.event !== 'issue_comment' || run.path !== callerPath || run.head_branch !== env.DEFAULT_BRANCH ||
      run.repository?.full_name !== proof.repository || run.head_repository?.full_name !== proof.repository ||
      !positiveNumber(run.repository.id) || run.head_repository.id !== run.repository.id ||
      typeof run.head_sha !== 'string' || !SHA40.test(run.head_sha) || !positiveNumber(run.run_attempt)) return false;
  const recordedAt = Date.parse(run.created_at);
  if (!Number.isFinite(recordedAt) || recordedAt > now || now - recordedAt > RECORD_MAX_AGE_MS) return false;

  const expected = `${env.WORKFLOW_REPOSITORY}/.github/workflows/ai-code-review.yml`;
  const called = run.referenced_workflows?.filter((workflow) => workflow.path?.split('@')[0] === expected);
  if (called?.length !== 1 || called[0].sha !== env.WORKFLOW_SHA) return false;
  // issue_comment sets run.head_sha to the default-branch revision. A PR association
  // is often absent, so the run-bound coverage artifact must supply the reviewed refs.
  if (!Array.isArray(run.pull_requests) ||
      (run.pull_requests.length > 0 && !run.pull_requests.some((item) => item.number === proof.number &&
        item.head?.sha === proof.head && item.base?.ref === proof.base))) return false;

  const listing = await api.artifacts(proof.run);
  if (!Array.isArray(listing.artifacts) || listing.total_count !== listing.artifacts.length) return false;
  const artifacts = listing.artifacts.filter((artifact) => artifact.name === COVERAGE_ARTIFACT);
  if (artifacts.length !== 1) return false;
  const artifact = artifacts[0];
  if (!positiveNumber(artifact.id) || artifact.expired !== false ||
      !Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes < 1 ||
      artifact.size_in_bytes > MAX_ARTIFACT_BYTES || String(artifact.workflow_run?.id) !== proof.run ||
      artifact.workflow_run.head_sha !== run.head_sha || artifact.workflow_run.head_branch !== run.head_branch ||
      artifact.workflow_run.repository_id !== run.repository.id || artifact.workflow_run.head_repository_id !== run.head_repository.id) return false;

  const coverage = await readArtifact({ repository: proof.repository, artifactId: artifact.id, env });
  return decideCouncilRecord({ reviewResult: run.conclusion, record: coverage, pr, currentBaseSha, policy: proof.policy,
    runId: proof.run, attempt: run.run_attempt, number: proof.number, repository: proof.repository,
    plainRequest: true }).action === 'publish';
}

/**
 * The `gate` subcommand: never throws; any failure is skip=false.
 * @param {{ env: Record<string, string | undefined>, fetchImpl?: typeof fetch, now?: () => number }} o
 */
export async function runGate({ env, fetchImpl = fetch, readArtifact = readCoverageArtifact, now = Date.now }) {
  /** @type {ReturnType<typeof decideCouncilRepeat>} */
  let decision;
  try {
    const n = Number(env.PR_NUMBER);
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('PR_NUMBER is not a pull request number');
    const repository = String(env.REPOSITORY);
    if (!plainCouncilRequest(env) || !trustedRequest(env)) return { skip: false, reason: 'this request does not qualify for reuse' };
    const policy = policyFingerprint(env.WORKFLOW_SHA, env.WORKFLOW_INPUTS);
    const api = client({ token: String(env.GH_TOKEN ?? ''), apiUrl: env.GITHUB_API_URL ?? 'https://api.github.com',
      repository, fetchImpl, signal: AbortSignal.timeout(15_000) });
    const pr = await api.pull(n);
    if (!sameRepository(pr, repository) || pr.number !== n || pr.head?.sha !== env.VERIFIED_HEAD) {
      return { skip: false, reason: 'the PR does not match the checked-out review head' };
    }
    const comments = await api.comments(n);
    const currentBaseSha = await api.baseSha(pr.base?.ref);
    const checkedAt = now();
    decision = decideCouncilRepeat({ event: env.EVENT_NAME, pr, currentBaseSha, comments, now: checkedAt,
      repository, runId: env.RUN_ID, policy, number: n });
    if (decision.skip && !await verifyRecordedCouncil(api, decision.matched, pr, currentBaseSha, env, readArtifact, checkedAt)) {
      return { skip: false, reason: 'the Actions run and coverage artifact did not verify' };
    }
    if (decision.skip) {
      const latest = await api.pull(n);
      if (!reuseMatchesPull(decision.matched, latest, await api.baseSha(latest?.base?.ref))) {
        return { skip: false, reason: 'the PR changed during repeat verification' };
      }
    }
  } catch {
    decision = { skip: false, reason: 'repeat evidence was unavailable' };
  }
  return decision;
}

/**
 * The `record` subcommand, after every council on both events (#4788 review 10). Exit 1 on a
 * comment-API error, and on an unreadable record after a successful review (after clearing); the
 * job is continue-on-error, so neither changes the council run's conclusion (#4788 review 2).
 * @param {{ env: Record<string, string | undefined>, fetchImpl?: typeof fetch }} o
 * @returns {Promise<{ code: number, message: string }>}
 */
export async function runRecord({ env, fetchImpl = fetch }) {
  const n = Number(env.PR_NUMBER);
  if (!Number.isSafeInteger(n) || n < 1) return { code: 1, message: 'PR_NUMBER is not a pull request number' };
  const repository = String(env.REPOSITORY);
  if (!trustedRequest(env)) return { code: 0, message: 'this request cannot write a council record' };
  const api = client({ token: String(env.GH_TOKEN ?? ''), apiUrl: env.GITHUB_API_URL ?? 'https://api.github.com', repository, fetchImpl });
  /** @type {unknown} */
  let record = null;
  let unreadable = false;
  if (env.REVIEW_RESULT === 'success') {
    try {
      record = JSON.parse(env.COVERAGE_JSON);
    } catch {
      unreadable = true;
    }
  }
  try {
    const pr = await api.pull(n);
    if (!sameRepository(pr, repository)) return { code: 0, message: 'the PR head is outside this repository' };
    const policy = policyFingerprint(env.WORKFLOW_SHA, env.WORKFLOW_INPUTS);
    const comments = await api.comments(n);
    // An unavailable base must clear sticky evidence just like a changed base.
    const currentBaseSha = record === null ? undefined : await api.baseSha(pr.base?.ref).catch(() => undefined);
    const decision = decideCouncilRecord({ reviewResult: env.REVIEW_RESULT, record, pr, currentBaseSha, policy, runId: env.RUN_ID,
      plainRequest: plainCouncilRequest(env), repository, number: n, attempt: env.GITHUB_RUN_ATTEMPT });
    const mine = comments.filter((c) => recordOf(c) !== null);
    const newest = mine.at(-1);
    // #4788 review 8: every older record comment is cleared (PATCH, the permission the sticky
    // update already uses), so at most the newest is ever published and duplicates self-heal.
    for (const c of mine.slice(0, -1)) {
      if (c.body !== CLEARED_BODY) await api.update(c.id, CLEARED_BODY);
    }
    if (decision.action === 'publish') {
      const body = recordBody(decision);
      if (newest === undefined) await api.create(n, body);
      else if (newest.body !== body) await api.update(newest.id, body);
      return { code: 0, message: `published the council record for ${decision.head} (run ${decision.run})` };
    }
    if (newest !== undefined && newest.body !== CLEARED_BODY) await api.update(newest.id, CLEARED_BODY);
    if (unreadable) return { code: 1, message: 'the coverage record of a successful council could not be read; the council record was cleared' };
    return { code: 0, message: `no council record published: ${decision.reason}` };
  } catch (err) {
    return { code: 1, message: `the council record could not be written (${err instanceof Error ? err.message : String(err)})` };
  }
}

async function main() {
  const sub = process.argv[2];
  const env = process.env;
  if (sub === 'gate') {
    const d = await runGate({ env });
    const line = d.skip
      ? `Council repeat gate: reusable, ${d.reason}: ${d.matched?.url} (head ${d.matched?.head}, run ${d.matched?.run}). For a fresh council, push a commit, then request the council again (a push alone runs no council).`
      : `Council repeat gate: the council runs, ${d.reason}.`;
    if (env.GITHUB_OUTPUT && d.skip && d.matched) {
      const proof = parseReuseProof(JSON.stringify(d.matched));
      if (proof) appendFileSync(env.GITHUB_OUTPUT, `proof=${JSON.stringify(proof)}\n`);
    }
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
    console.info(`::notice title=Council repeat gate::${line.replace(/[\r\n%]/g, ' ')}`);
    return 0;
  }
  if (sub === 'record') {
    const r = await runRecord({ env });
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `Council record: ${r.message}\n`);
    if (r.code === 0) console.info(`::notice title=Council record::${r.message.replace(/[\r\n%]/g, ' ')}`);
    else console.error(`::error title=Council record::${r.message.replace(/[\r\n%]/g, ' ')}`);
    return r.code;
  }
  console.error('usage: council-repeat-gate.mjs gate|record');
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
