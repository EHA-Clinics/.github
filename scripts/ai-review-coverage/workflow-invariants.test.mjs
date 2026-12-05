/**
 * workflow-invariants.test.mjs — asserts the SHIPPED workflow YAML cannot be vacuous.
 *
 * EHAC-2057 is a gate that could not fail. The two mechanisms that make a GitHub gate
 * unfailable are (a) an error-suppression key, which makes GitHub report a failing job as
 * GREEN, and (b) a skipped job, because "successful check statuses are success, skipped and
 * neutral" — a skipped check counts as passing. Neither is visible from a unit test of the
 * gate's JavaScript; both are visible only in the YAML. So this spec reads the real file
 * from disk and parses it.
 *
 * Deliberately dependency-free: Node built-ins only, block isolation by indentation. Adding
 * a YAML parser to prove the gate is honest would put a third-party package between the
 * assertion and the artefact.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { ELEK_REF_VERIFIED } from './elek-prompt-budget.mjs';
import { NOT_REVIEWED_REASONS } from './measure-review-coverage.mjs';
import { readReasoningModes } from './reasoning-policy.mjs';
import {
  findSuppressionKeys,
  inspectGateCheckoutIdentity,
} from './gate-ref-identity.mjs';

const WORKFLOW = join(import.meta.dirname, '..', '..', '.github', 'workflows', 'ai-code-review.yml');
const TESTS_WORKFLOW = join(import.meta.dirname, '..', '..', '.github', 'workflows', 'coverage-gate-tests.yml');

/** Keys that make GitHub report a failing job or step as green. */
const ERROR_SUPPRESSION_KEYS = ['continue-on-error'];

const source = () => readFileSync(WORKFLOW, 'utf8');

/** Read a quoted workflow_call input default without depending on a YAML parser. */
function stringInputDefault(input) {
  const match = source().match(
    new RegExp(`^ {6}${input}:\\n(?:(?!^ {6}[A-Za-z0-9_-]+:)[\\s\\S])*?^ {8}default: '([^']*)'`, 'm'),
  );
  if (!match) throw new Error(`quoted default for ${input} not found in ${WORKFLOW}`);
  return match[1];
}

/** True for a `jobs.<id>:` line (two-space indent, bare key, nothing after the colon). */
const isJobKeyLine = (line) => /^ {2}[A-Za-z0-9_-]+:\s*$/.test(line);

/**
 * Isolate a top-level job block by walking back from any line inside it to the enclosing
 * `jobs.<id>:` key, then forward to the next one.
 * @param {string} text
 * @param {RegExp} anchor a line pattern known to live inside the wanted job
 * @returns {{key: string, block: string, lines: string[]}}
 */
function jobBlock(text, anchor) {
  const lines = text.split('\n');
  const hit = lines.findIndex((line) => anchor.test(line));
  if (hit < 0) throw new Error(`anchor ${anchor} not found in ${WORKFLOW}`);
  let start = hit;
  while (start > 0 && !isJobKeyLine(lines[start])) start--;
  if (!isJobKeyLine(lines[start])) throw new Error('could not find the enclosing job key');
  let end = start + 1;
  while (end < lines.length && !isJobKeyLine(lines[end])) end++;
  const slice = lines.slice(start, end);
  return { key: lines[start].trim().replace(/:$/, ''), block: slice.join('\n'), lines: slice };
}

/** Strip `#` comment lines so a comment mentioning a forbidden key cannot fail the spec. */
const withoutComments = (block) =>
  block
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');

describe('the AI Review Coverage job cannot be suppressed and cannot be skipped', () => {
  const gate = () => jobBlock(source(), /^ {4}name:\s*AI Review Coverage\s*$/);

  it('exists as its own top-level job named exactly "AI Review Coverage"', () => {
    const { key, block } = gate();
    // The job name is an observability contract consumed by dashboards and automation.
    // The check is permanently advisory and is not a branch-protection requirement.
    expect(key).toBe('coverage-gate');
    expect(block).toMatch(/^ {4}name: AI Review Coverage(?: |$)/m);
  });

  it('carries no error-suppression key', () => {
    const block = withoutComments(gate().block);
    for (const key of ERROR_SUPPRESSION_KEYS) {
      expect(block, `gate job must not contain ${key} — GitHub would report a failing job as green`).not.toContain(key);
    }
  });

  it('has an `if:` of exactly always() — nothing else', () => {
    const matches = gate()
      .lines.map((line) => line.match(/^ {4}if:\s*(.+?)\s*$/))
      .filter(Boolean);
    // Exactly one job-level `if:`, and its value is exactly always(). Any other condition
    // (a paths-filter output, a draft check, success()) makes the job skippable, and a
    // skipped check counts as passing.
    expect(matches).toHaveLength(1);
    expect(matches[0][1]).toBe('always()');
  });

  it('has no step-level `if:` that could skip the assertion', () => {
    const stepIfs = gate().lines.filter((line) => /^ {8}if:/.test(line));
    expect(stepIfs).toEqual([]);
  });

  it('needs the review job, so it cannot report before the review has resolved', () => {
    expect(gate().block).toMatch(/^ {4}needs: review\s*$/m);
  });

  it('actually runs the asserting script', () => {
    expect(gate().block).toContain('assert-review-coverage.mjs');
    expect(gate().block).toContain('REVIEW_RESULT: ${{ needs.review.result }}');
    expect(gate().block).toContain('COVERAGE_JSON: ${{ needs.review.outputs.coverage_json }}');
  });

  it('does not request `actions: read` (U3 comes from review_summary_json, not the log API)', () => {
    expect(withoutComments(source())).not.toContain('actions: read');
  });
});

describe('the review job exports the coverage record', () => {
  const review = () => jobBlock(source(), /^ {4}name: AI Code Review \(/);

  it('declares the coverage_json job output', () => {
    expect(review().block).toMatch(
      /^ {6}coverage_json: \$\{\{ steps\.coverage\.outputs\.coverage_json \}\}\s*$/m,
    );
  });

  it('runs the producer with `id: coverage` and `if: always()`', () => {
    const block = review().block;
    expect(block).toContain('id: coverage');
    expect(block).toContain('measure-review-coverage.mjs');
    // The producer must emit even when elek failed.
    expect(block).toMatch(/id: coverage\n(?: {8}#.*\n)* {8}if: always\(\)/);
  });

  it('passes the elek pin to the producer as a LITERAL SHA so U1 can detect drift', () => {
    expect(review().block).toMatch(
      new RegExp(`^ {10}ELEK_REF: ${ELEK_REF_VERIFIED}\\s*$`, 'm'),
    );
  });

  // EHAC-2103 — the configured council must reach the PRODUCER, not just the elek step.
  // Before this, review_models/validator_model were passed only to elek, so the coverage
  // record had nothing to compare modelRuns against and the comment's model claims were
  // structurally uncheckable. Dropping either line silently returns us to that state.
  it('passes the configured council models to the producer', () => {
    const block = review().block;
    expect(block).toMatch(/^ {10}REVIEW_MODELS: \$\{\{ inputs\.review_models \}\}\s*$/m);
    expect(block).toMatch(/^ {10}VALIDATOR_MODEL: \$\{\{ inputs\.validator_model \}\}\s*$/m);
  });

  // EHAC-2060 — scope must be a VERDICT inside this job, never a skip upstream.
  //
  // A caller-side `on.pull_request.paths` filter or draft `if:` prevents the workflow from
  // dispatching, making an intentional decline indistinguishable from a missing run. These
  // invariants keep the decision here, where it can produce a named NOT_REVIEWED result.
  it('resolves review scope in a step, so an out-of-scope PR still reports', () => {
    const block = review().block;
    expect(block).toContain('id: scope');
    expect(block).toMatch(/^ {8}if: steps\.scope\.outputs\.in_scope == 'true'\s*$/m);
    expect(block).toMatch(/^ {10}SKIP_REASON: \$\{\{ steps\.scope\.outputs\.skip_reason \}\}\s*$/m);
  });

  // EHAC-2060 — the producer's `if: always()` is worthless if its script is not on disk.
  // A step with no `if:` defaults to success(), so before this the gate-script checkout
  // skipped on every failed review and the producer died on "Cannot find module".
  it('checks out the gate scripts even when the review failed', () => {
    const block = review().block;
    expect(block).toMatch(
      /- name: Checkout coverage gate scripts\n(?: {8}#.*\n)* {8}if: always\(\)/,
    );
  });

  it('gates only the elek step on scope — never the job', () => {
    // A job-level `if:` here would skip the coverage job too (it `needs: review`), which is
    // exactly the absence-not-green failure this work exists to remove.
    const jobIfs = review().lines.filter((line) => /^ {4}if:/.test(line));
    expect(jobIfs).toEqual([]);
  });

  // EHAC-2294 — bot AUTHORSHIP is decided here, and it has to be, because elek decides it
  // from `github.actor` and therefore decides it wrongly. Measured 2026-08-22..24: 41 of 125
  // model runs were bot-authored PRs, all 41 with a human actor.
  it('declines a bot-authored PR inside the scope step, before elek is invoked', () => {
    const block = review().block;
    // The verdict is emitted as a skip_reason, so it flows through the existing SKIP_REASON
    // wiring asserted above and lands in the coverage record rather than skipping the check.
    expect(block).toContain('skip_reason=pr_author_is_bot_not_allowlisted');
    // The decision needs the allowlist, or it would decline a bot a caller deliberately
    // admitted — disagreeing with elek about who is allowed, in the stricter direction.
    expect(block).toMatch(/^ {10}ALLOWED_BOTS: \$\{\{ inputs\.allowed_bots \}\}\s*$/m);
  });

  it('resolves the PR author BEFORE the elek step, not after it', () => {
    // Ordering is the whole mechanism: decided after elek ran, this would be an explanation
    // rather than a control, and the council would already have been paid for.
    const block = review().block;
    // Both anchors are LINE-EXACT on purpose. An earlier draft used indexOf on the bare step
    // name and silently matched a renamed `AI Code Review via OpenRouterX` by prefix — the
    // ordering claim held against a step that no longer existed. Caught by mutating the step
    // name and finding the suite still green.
    const decision = block.search(/^ *echo "skip_reason=pr_author_is_bot_not_allowlisted"/m);
    const elek = block.search(/^ {6}- name: AI Code Review via OpenRouter$/m);
    expect(decision).toBeGreaterThan(-1);
    expect(elek).toBeGreaterThan(-1);
    expect(decision).toBeLessThan(elek);
  });

  it('declines closed or merged pull requests before invoking elek', () => {
    const block = review().block;
    const decision = block.search(/^ *echo "skip_reason=pull_request_not_open"/m);
    const elek = block.search(/^ {6}- name: AI Code Review via OpenRouter$/m);
    expect(block).toContain('PR_STATE');
    expect(decision).toBeGreaterThan(-1);
    expect(elek).toBeGreaterThan(-1);
    expect(decision).toBeLessThan(elek);
  });

  // EHAC-2294 — the gate above was INERT on the comment path until this landed.
  //
  // On an `issue_comment` event there is no `github.event.pull_request`, and no on-demand
  // caller in either consumer passes `pr_number`. PR_NUMBER was therefore empty, every lookup
  // in the step was skipped, and `@ai-review` on a Renovate PR still bought a full council —
  // observed live on eha-care-infra #506 (run 32849221664) the first time it was tried.
  //
  // A shipped control that is silently inert on one of its two trigger paths is the exact
  // failure class this file exists to catch, so it is asserted rather than remembered.
  it('resolves the PR number on the issue_comment path too, or the gate is inert there', () => {
    const block = review().block;
    const line = block.match(/^ {10}PR_NUMBER: (.+)$/m);
    expect(line, 'PR_NUMBER is no longer declared in the scope step').not.toBeNull();
    expect(line[1]).toContain('github.event.issue.number');
    // Ordering matters: pull_request.number must still win where it exists, because
    // issue.number is absent on pull_request events and would otherwise blank the value.
    expect(line[1].indexOf('github.event.pull_request.number')).toBeLessThan(
      line[1].indexOf('github.event.issue.number'),
    );
  });

  it('fails OPEN when the author lookup fails — a human PR is never silently skipped', () => {
    // The asymmetry is deliberate and is the reason this is asserted rather than assumed: a
    // needless council costs dollars, a silently skipped one costs a defect on the base
    // branch. Same posture as the `could not list changed files` branch.
    const block = review().block;
    expect(block).toMatch(
      /could not resolve the pull request state and author — treating it as open and human so the review still runs/,
    );
  });
});

/**
 * elek eha-v1.7.0 lens failover, re-implemented so a chain is computed from the shipped roster
 * rather than asserted from memory (EHAC-3622). It mirrors src/review/strategy.ts:143-189:
 * identity is the lower-cased last two path segments (normalizeModelIdentity); the roster is
 * de-duplicated in order (distinctModels); a failed lens retries ONCE on the next distinct
 * model after its own, wrapping round (selectFailoverModel). It returns the identity, not the
 * spec, because every caller here compares identities.
 */
const modelIdentity = (id) => String(id ?? '').trim().toLowerCase().replace(/\/+/g, '/').replace(/^\/|\/$/g, '')
  .split('/').filter(Boolean).slice(-2).join('/');
function selectFailoverModel(roster, assigned) {
  const distinct = [...new Set(roster.map(modelIdentity))];
  const own = modelIdentity(assigned);
  const index = distinct.indexOf(own);
  const start = index >= 0 ? index + 1 : 0;
  for (let i = 0; i < distinct.length; i++) {
    const candidate = distinct[(start + i) % distinct.length];
    if (candidate !== own) return candidate;
  }
  return undefined;
}

// EHAC-2166 — the council model config, guarded on the two ways it has actually gone wrong.
describe('council model configuration', () => {
  it('pins the council roster in lens order', () => {
    const models = stringInputDefault('review_models').split(',').map((model) => model.trim());

    // AMENDED 2026-10-16 (EHAC-2844, owner ruling 1): Design moves to mimo-v2.6-pro and Tests
    // to minimax-m3, both admitted by the key-backed guardrail probe (eha_care #4770, run
    // 38911217929: HTTP 200 under data_collection deny); Risk and Operations stay on GLM.
    // AMENDED 2026-10-17 (EHAC-3622): mimo leaves (design 17/27, failover retries 1/14 on elek
    // 061c438). Design moves to minimax-m3.
    // AMENDED 2026-10-17 (EHAC-3622, owner's final roster "glm tests + v4-pro audit"): Tests moves
    // to glm-5.3-flash. v4.1-flash failed the canary Tests lens with invalid_output (run
    // 39063907146), and a direct probe showed it leaves its final JSON in the reasoning channel
    // at every cap.
    // AMENDED 2026-10-27 (DL-20261023-405, canary evidence): the roster is inverted. A
    // 54-council diagnosis put 17/54 councils degraded with final lens failures operations 7,
    // risk 6, tests 6, design 0; every failing lens ran glm-5.3-flash. A three-council canary on
    // a #5115-shaped input ran minimax-m3 on all four lenses: 12/12 lens runs succeeded on
    // attempt 1, no failover, no failure class. MiniMax M3 now takes Risk, Tests and Operations.
    // GLM keeps only Design because the roster must stay four entries with at least two reviewer
    // families and no other in-roster model may be a lens (V4.1 Flash is the validator, V4 Pro
    // 0813 the advisor). Failover now crosses families.
    // EHAC-4082 / DL-684: M3.1 Flash failed all three physical lens attempts in
    // run 41812032952. Restore M3, proven on all three lenses in run 41717236932;
    // Design stays GLM Flash, while GLM 5.3 remains the new independent advisor.
    expect(models).toEqual([
      'openrouter/minimax/minimax-m3',
      'openrouter/z-ai/glm-5.3-flash',
      'openrouter/minimax/minimax-m3',
      'openrouter/minimax/minimax-m3',
    ]);

    // Exactly four. Lens binding is positional over a fixed four-lens catalog
    // (models[i % models.length] in elek src/review/strategy.ts): a short list round-robins
    // and a long one silently drops the extras. Length is what actually protects the
    // lens -> model binding, and it is not relaxed.
    expect(models.length).toBe(4);

    // RELAXED 2026-09-20 (EHAC-2635). This asserted `new Set(models).size === 4` — one
    // distinct model per lens. Risk and Operations now deliberately share glm-5.3-flash on
    // cost grounds (owner decision, ~$15/month against the cheapest distinct alternative),
    // so the council carries three distinct reviewer models rather than four.
    //
    // The weaker property is still worth asserting, because the failure this guard exists to
    // catch is collapse, not duplication: a council whose lenses all run one model is not a
    // council, it is one opinion rendered four times. Two independent families remain.
    // RELAXED AGAIN 2026-10-17 (EHAC-3622, owner's final roster): >= 3 -> >= 2. glm takes risk,
    // tests and operations, and minimax takes design. Two reviewer families remain, plus
    // deepseek-v4-pro-0813 as the independent audit (advisor) and deepseek-v4.1-flash as the
    // validator. The collapse this guards against (one model on every lens) still fails.
    expect(new Set(models).size).toBeGreaterThanOrEqual(2);

    // AMENDED 2026-10-16 (EHAC-2844, ruling 1): the validator is deepseek-v4.1-flash, with
    // deepseek-v4-pro-0813 as its one validator-review failover (EHAC-2522, below).
    expect(stringInputDefault('validator_model')).toBe('openrouter/deepseek/deepseek-v4.1-flash');
  });

  // Independence: the validator is not also a reviewer lens, so it audits opinions it did not
  // write. Kept as its own case so a lesion on it is not hidden behind the roster pin above.
  // AMENDED 2026-10-17 (EHAC-3622, owner's final roster): STRICT for every lens. The Tests
  // exception is gone with v4.1-flash's Tests slot, so no lens's first attempt may run the
  // validator's model.
  // FAILOVER RETRIES ARE DELIBERATELY NOT CHECKED. Standing owner ruling 2026-10-17
  // (EHAC-3622), Adam: "Allow it for any lens." Any lens's one failover retry may land on the
  // validator's model. No chain does under this roster (glm -> minimax -> glm), but a check
  // would still be a gate the ruling forbids from failing. What constrains a failover target is
  // the evidence case below.
  it('keeps every lens off the validator model on its first attempt', () => {
    const roster = stringInputDefault('review_models').split(',').map((model) => model.trim());
    const LENSES = ['risk', 'design', 'tests', 'operations'];
    const validator = modelIdentity(stringInputDefault('validator_model'));
    const sharing = LENSES.filter((lens, i) => modelIdentity(roster[i]) === validator);
    expect(sharing, `lens(es) on the validator model: ${sharing.join(', ')}`).toEqual([]);
  });

  // EHAC-3622 (2026-10-17, owner's final roster "glm tests + v4-pro audit"). The independent
  // audit (elek's advisor lens, role validator-review) is only independent if it runs a model
  // that neither wrote a lens report nor reconciles them. Its one pinned failover must also
  // differ from it: elek refuses to re-ask the model that just failed (strategy.ts:258-263),
  // which would leave the audit lane with no failover at all.
  it('runs the audit lens on a model that is neither a lens nor the validator, and fails it over elsewhere', () => {
    const advisor = stringInputDefault('advisor_model');
    const lensModels = stringInputDefault('review_models').split(',').map(modelIdentity);
    expect(lensModels, 'the advisor model is also a lens model').not.toContain(modelIdentity(advisor));
    expect(modelIdentity(advisor), 'the advisor model is the validator model').not.toBe(modelIdentity(stringInputDefault('validator_model')));
    expect(
      modelIdentity(stringInputDefault('validator_review_failover_model')),
      'the audit-lane failover is the advisor model itself',
    ).not.toBe(modelIdentity(advisor));
    const forwards = withoutComments(source())
      .split('\n')
      .filter((line) => /^ {10}advisor_model: \$\{\{ inputs\.advisor_model \}\}\s*$/.test(line));
    expect(forwards, 'the elek step must forward advisor_model exactly once').toHaveLength(1);
    // The pin comes LAST so the independence assertions above are what a lesion reds on.
    expect(advisor).toBe('openrouter/z-ai/glm-5.3');
  });

  // EHAC-2522 (elek #22, eha-v1.7.0). The validator-review lane fails over ONCE on
  // invalid_output (and, since elek #25 eha-v1.9.0, EHAC-3644, on max_turns) to a pinned
  // model. elek's own default is empty (no failover), so the real
  // default lives here, and it only works if the elek step forwards it.
  it('defaults and forwards the validator-review failover model', () => {
    const failover = stringInputDefault('validator_review_failover_model');
    // AMENDED 2026-10-17 (EHAC-3622): the audit lane runs advisor_model (v4-pro-0813), so the
    // failover moves to deepseek-v4.1-flash. It must differ from the ADVISOR, the model the lane
    // actually runs; that is asserted in the advisor case above.
    expect(failover).toBe('openrouter/deepseek/deepseek-v4.1-flash');
    const forwards = withoutComments(source())
      .split('\n')
      .filter((line) => /^\s+validator_review_failover_model: \$\{\{ inputs\.validator_review_failover_model \}\}\s*$/.test(line));
    expect(forwards, 'the elek step must forward validator_review_failover_model exactly once').toHaveLength(1);
    // Forwarded in the elek step's `with:`, next to validator_model, not in some other step.
    const step = withoutComments(source()).match(/uses: EHA-Clinics\/elek@[0-9a-f]{40}[\s\S]*?\n {8}with:\n((?: {10}.*\n| *\n)+)/);
    expect(step, 'elek step with: block not found').not.toBeNull();
    expect(step[1]).toMatch(/^ {10}validator_model: \$\{\{ inputs\.validator_model \}\}$/m);
    expect(step[1]).toMatch(/^ {10}validator_review_failover_model: \$\{\{ inputs\.validator_review_failover_model \}\}$/m);
  });

  // EHAC-2635. The floating alias resolves to the April build, is subject to DeepSeek's
  // silent V4.1 reroute, and the workspace guardrail now carries it in ignored_models, so it
  // 404s with `model-ignored-by-guardrail` on every request. Measured on two repositories,
  // 2026-09-19T22:12Z: it took down the Risk lens and the validator simultaneously, and a
  // failed validator breaches the council at any degradation level. The dated
  // `-0813` snapshot is a DIFFERENT model with a different canonical slug, not a spelling of
  // the same one, so a substring check would be wrong here.
  it('never defaults to the retired deepseek-v4-pro alias', () => {
    const defaults = withoutComments(source())
      .split('\n')
      .filter((line) => /^ {8}default: '[^']*'/.test(line))
      .flatMap((line) => (line.match(/'([^']*)'/)?.[1] ?? '').split(','))
      .map((entry) => entry.split('=')[0].trim())
      .filter(Boolean);

    expect(defaults.length, 'no quoted defaults found').toBeGreaterThan(0);
    for (const entry of defaults) {
      expect(
        entry.replace(/^openrouter\//, ''),
        `"${entry}" is the retired v4-pro alias; use deepseek/deepseek-v4-pro-0813`,
      ).not.toBe('deepseek/deepseek-v4-pro');
    }
  });

  it('uses GLM 5.3 for synthesis failover and no retired or prohibited OpenRouter model (EHAC-4082)', () => {
    expect(stringInputDefault('validator_failover_model')).toBe('openrouter/z-ai/glm-5.3');
    for (const input of ['model', 'review_models', 'validator_model', 'advisor_model',
      'validator_review_failover_model', 'validator_failover_model', 'cost_rates',
      'openrouter_model_reasoning_modes']) {
      expect(stringInputDefault(input), input).not.toMatch(/openrouter\/(?:google|openai|anthropic)\//);
      expect(stringInputDefault(input), input).not.toContain('deepseek-v4-pro');
    }
  });

  it('budgets GLM 5.3 Flash at the conservative standard rate', () => {
    const rates = stringInputDefault('cost_rates').split(',');
    expect(rates).toContain('openrouter/z-ai/glm-5.3-flash=0.15:0.50');
  });

  // EHAC-2844 (2026-10-16). Rates read from the OpenRouter endpoint listings: v4-pro-0813 was
  // budgeted at HALF its price (0.66:1.98 against 1.32:3.96), so max_cost_usd under-counted the
  // validator. EHAC-4082 replaces that model with GLM 5.3; new model prices use the
  // upper public endpoint rates observed 2026-11-04, so premium routes remain budgeted.
  it('prices every council model, including the new conservative endpoint ceilings', () => {
    const rates = stringInputDefault('cost_rates').split(',').map((entry) => entry.trim());
    expect(rates).toContain('openrouter/minimax/minimax-m3=0.60:2.40');
    expect(rates).toContain('openrouter/deepseek/deepseek-v4.1-flash=0.30:1.20');
    expect(rates).toContain('openrouter/z-ai/glm-5.3=2.80:8.80');
    expect(rates.some((entry) => entry.includes('mimo-v2.5-pro'))).toBe(false);
  });

  // EHAC-3622 (2026-10-17). This is the converse of the orphan-rate check below. An unpriced
  // model resolves in elek to source "unknown" and $0, and selectReviewPlanWithinBudget then
  // drops it from the figure compared with max_cost_usd. So every model the council can run
  // (each lens, the validator, the validator-review failover and the solo `model`) needs an
  // exact rate here, and the cap must never silently stop counting a lens.
  it('prices every model the council can run', () => {
    const canonical = (id) => id.trim().replace(/^openrouter\//, '');
    const priced = new Set(
      stringInputDefault('cost_rates').split(',').map((entry) => canonical(entry.split('=')[0])),
    );
    const runnable = [
      ...stringInputDefault('review_models').split(','),
      stringInputDefault('validator_model'),
      stringInputDefault('advisor_model'),
      stringInputDefault('validator_review_failover_model'),
      stringInputDefault('validator_failover_model'),
      stringInputDefault('model'),
    ].map(canonical).filter(Boolean); // an empty failover input disables it; nothing to price
    const unpriced = [...new Set(runnable)].filter((model) => !priced.has(model));
    expect(unpriced, `council models with no cost_rates entry: ${unpriced.join(', ')}`).toEqual([]);
  });

  // EHAC-3622 (2026-10-17). mimo-v2.6-pro left the council on measured failure. On elek
  // eha-v1.7.0 (061c438, 27 eha_care councils) it finished design 17/27, with 9 of the
  // failures at the 900s wall clock, and 1/14 as a failover retry (13 timeouts). Its reasoning
  // cap, cost rate and roster slot went together. Re-admitting any MiMo build should take new
  // evidence and a deliberate edit here, not a quiet roster change. Comments are excluded, so the
  // AMENDED history in the workflow cannot trip this check.
  it('runs no MiMo model in any roster input', () => {
    const inputs = [
      'review_models',
      'validator_model',
      'advisor_model',
      'validator_review_failover_model',
      'validator_failover_model',
      'model',
      'cost_rates',
      'openrouter_model_reasoning_modes',
    ];
    for (const input of inputs) {
      expect(stringInputDefault(input), `${input} still names a MiMo model`).not.toMatch(/mimo/i);
    }
  });

  // EHAC-3622 (2026-10-17). A lens whose run fails retries ONCE on the next distinct roster
  // model, wrapping round. That is elek eha-v1.7.0 src/review/strategy.ts:175-189
  // (selectFailoverModel over distinctModels, identity = lower-cased last two path segments).
  // It is re-implemented here so the chain is computed from the shipped roster, not asserted
  // from memory. Each failover target must have recorded live evidence, pinned below with run
  // ids: a reviewer success, plus a success on the current elek pin 061c438 in a reviewer or
  // validator-review role. So a new model cannot become a failover target without its evidence
  // being added in the same change.
  it('fails every lens over to a model with live success on the pinned elek', () => {
    const elekPin = withoutComments(source()).match(/uses: EHA-Clinics\/elek@([0-9a-f]{40})/)?.[1];
    expect(elekPin, 'elek pin not found in the workflow').toBeDefined();

    // EHAC-4082 / DL-684: actual run 41717236932 succeeded on all four reviewer
    // lenses at the shipped Elek 0e3dfd02. No failed M3.1 Flash attempt is reused as M3 proof.
    // Only failover TARGETS need an entry. Under the final roster those are glm and minimax.
    const LIVE_SUCCESS = {
      'z-ai/glm-5.3-flash': {
        reviewer: { pin: '0e3dfd0', evidence: 'design success; run 41717236932' },
        current: { pin: '0e3dfd0', role: 'reviewer', evidence: 'run 41717236932' },
      },
      'minimax/minimax-m3': {
        reviewer: { pin: '0e3dfd0', evidence: 'risk, tests and operations success; run 41717236932' },
        current: { pin: '0e3dfd0', role: 'reviewer', evidence: 'run 41717236932' },
      },
    };

    // Which evidence pins count for a shipped elek pin. One entry per shipped pin, never a
    // wildcard. A re-pin reds in the loop below until its entry is added. An older pin may be carried only
    // with proof that the lens path did not change:
    //  - 1af0b35 (elek #24, eha-v1.8.0, EHAC-3622 gap 1) is ADDITIVE to the lens path over
    //    061c438. Diffed 2026-10-18: src/review/lens-execution.ts is byte-identical, and the
    //    lens functions in strategy.ts (selectFailoverModel, resolveLensRetry,
    //    resolveReviewPlan) are unchanged; strategy.ts has additions only. The only existing
    //    code that changed is run.ts's final-synthesis attempt and its cost estimate.
    //  - dc50801 (elek #25, eha-v1.9.0, EHAC-3644) leaves the REVIEWER failover path as it was
    //    at 1af0b35, and so carries the same evidence. Diffed 2026-10-19: lens-execution.ts
    //    changed one doc comment only; selectFailoverModel and resolveReviewPlan are unchanged;
    //    in resolveLensRetry only the validator-review branch moved (max_turns joins
    //    invalid_output for the pinned failover), and the reviewer branch below it is unchanged.
    //    One change does reach reviewer lenses: pi.ts appends a sentence stating the turn budget
    //    to every review system prompt. It changes no model assignment or failover target.
    //  - 0e3dfd02 (elek #26-#31, untagged main) carries the same evidence again. Diffed
    //    2026-10-29 (dc50801...0e3dfd02: six commits, 22 files): in src/review/strategy.ts
    //    selectFailoverModel, resolveLensRetry, resolveReviewPlan and distinctModels are
    //    BYTE-IDENTICAL, and src/review/lens-execution.ts only passes promptUsage through and
    //    turns an all-tools-errored run into `tool_access`. No model assignment and no roster
    //    derivation changed. What DID change is retry BUDGET and classification, prompt order,
    //    telemetry and the compiler config: #26 gives the one timeout retry the full
    //    min(R, remaining) instead of R/2 and moves provider_transient from same-model to
    //    NEXT-DISTINCT-MODEL (runaway and tool_access are new retryable classes on the same
    //    target) — those targets are the same two roster models this chain computes, glm and
    //    minimax, each with recorded evidence below, so no new target enters the set and no
    //    new evidence is claimed; #28's first_turn_timeout_seconds defaults to 0 (disabled);
    //    #30 packs the Tests lens tests-first (a prompt order, not a model); #29 adds promptUsage
    //    telemetry; #31 makes elek pass --tsconfig to tsx. A caller-visible note: the timeout
    //    retry's new full budget is bounded by the live job clock and the existing 2R guard, so
    //    this workflow's job_timeout_minutes arithmetic does not change.
    //  - 7c7bf07 carries the same evidence for distinct-model failovers. The plan,
    //    distinct-model selector and roster deduplication are byte-identical. The
    //    added slow_serving branch retries the exact same model, with only the
    //    run-local ignore list expanded. The abort can happen earlier and adds no
    //    attempt. The existing 37 + max(2×900, 2×1200) + 1200 = 3637s <= 3900s holds.
    const EVIDENCE_PINS_ACCEPTED_FOR = {
      '1af0b35': ['1af0b35', '061c438'],
      dc50801: ['dc50801', '1af0b35', '061c438'],
      '0e3dfd0': ['0e3dfd0', 'dc50801', '1af0b35', '061c438'],
      '7c7bf07': ['7c7bf07', '0e3dfd0', 'dc50801', '1af0b35', '061c438'],
    };

    const roster = stringInputDefault('review_models').split(',');
    const chain = Object.fromEntries(
      [...new Set(roster.map(modelIdentity))].map((model) => [model, selectFailoverModel(roster, model)]),
    );
    for (const [from, to] of Object.entries(chain)) {
      expect(to, `${from} has no distinct failover model`).toBeDefined();
      expect(
        LIVE_SUCCESS[to],
        `${from} fails over to ${to}, which has no recorded live success for elek ${elekPin}`,
      ).toBeDefined();
      expect(LIVE_SUCCESS[to].reviewer?.evidence, `${to} has no recorded success as a lens`).toMatch(/run \d{11}/);
      // The current-pin evidence must be FOR the pin the workflow ships, with a run id, so
      // evidence retained from an older elek cannot satisfy it. The only exception is an
      // EXPLICIT carry entry in EVIDENCE_PINS_ACCEPTED_FOR above. Pins compare on their first
      // 7 characters, so a full SHA recorded as evidence matches as well as a short one.
      const shipped = elekPin.slice(0, 7);
      const accepted = EVIDENCE_PINS_ACCEPTED_FOR[shipped];
      expect(accepted, `no evidence-pin entry for the shipped elek ${shipped}; add one with its lens-path proof`).toBeDefined();
      expect(accepted, `${to}'s current evidence is not for elek ${elekPin}`).toContain(String(LIVE_SUCCESS[to].current?.pin ?? '').slice(0, 7));
      expect(LIVE_SUCCESS[to].current.evidence, `${to} has no run id on the current pin`).toMatch(/run \d{11}/);
      expect(['reviewer', 'validator-review']).toContain(LIVE_SUCCESS[to].current.role);
    }
    // Fixed lens order plus next-distinct means each lens's fallback follows from the roster
    // order. A per-lens fallback choice (for example glm -> v4.1-flash) would need an elek change.
    expect(chain).toEqual({
      'z-ai/glm-5.3-flash': 'minimax/minimax-m3',
      'minimax/minimax-m3': 'z-ai/glm-5.3-flash',
    });
  });

  // Model-AGNOSTIC by design. An earlier draft asserted a specific model version and was
  // wrong twice over: glm-5.2 had to be reverted within the hour, and then GLM left the
  // council entirely. A version-pinned invariant would have blocked both changes. What must
  // hold whatever the council is made of: no cost_rates entry may name a model the council
  // does not actually use.
  it('carries no orphan cost_rates entry', () => {
    const yaml = withoutComments(source());

    // Read the model lines and the rates line separately. A whole-file scan is what let an
    // earlier draft match inside the rates line and, through greedy backtracking past the
    // `=`, yield a truncated id that could never be found again.
    const defaults = yaml.split('\n').filter((l) => /^ {8}default: '[^']*'/.test(l));
    const rateLine = defaults.find((l) => /=\d/.test(l));
    const modelLines = defaults.filter((l) => !/=\d/.test(l));
    expect(rateLine, 'cost_rates default not found').toBeDefined();

    const configured = new Set(
      modelLines.flatMap((l) => (l.match(/'([^']*)'/)?.[1] ?? '').split(',').map((s) => s.trim())),
    );
    const priced = (rateLine.match(/'([^']*)'/)?.[1] ?? '')
      .split(',')
      .map((e) => e.split('=')[0].trim())
      .filter(Boolean);
    expect(priced.length, 'cost_rates is empty').toBeGreaterThan(0);

    // A rate for a model nobody runs is dead config that silently rots — which is exactly how
    // `glm-5.1=0.98:3.08` survived for months while OpenRouter charged 1.40:4.40, leaving
    // max_cost_usd enforcing a budget against numbers that were not the price.
    for (const m of priced) {
      expect([...configured], `cost_rates prices "${m}", which no lens or validator uses`).toContain(m);
    }
  });

  it('does not use z-ai/glm-5.1 — it never converges (EHAC-2166)', () => {
    // Measured: >620s with zero content on a payload deepseek answered in 6.7s, and still
    // zero content at reasoning effort "low". Not repairable by configuration.
    //
    // Scoped to the CONFIG lines, not the whole file. `withoutComments` only strips `#`
    // lines, so a YAML `description: >` block that explains WHY glm-5.1 was removed counts
    // as content and would fail this test — punishing the documentation that stops someone
    // reintroducing it. What must hold is that no model line names it.
    const defaults = source()
      .split('\n')
      .filter((l) => /^ {8}default: '[^']*'/.test(l));
    expect(defaults.length, 'no default: lines found — the parser has drifted').toBeGreaterThan(0);
    for (const line of defaults) {
      expect(line, 'a model/rate default still names glm-5.1').not.toContain('glm-5.1');
    }
  });

  it('provider-qualifies any z-ai id, so pi cannot self-route it to NVIDIA', () => {
    // A bare `z-ai/*` id routes to NVIDIA (no key -> hang); deepseek/* and xiaomi/* already
    // resolve to OpenRouter. GLM 5.3 Flash therefore carries an explicit provider prefix.
    const yaml = withoutComments(source());
    for (const m of yaml.matchAll(/z-ai\/[a-z0-9.\-]+/g)) {
      const idx = m.index ?? 0;
      expect(yaml.slice(Math.max(0, idx - 11), idx), `bare z-ai id at offset ${idx}`).toContain('openrouter/');
    }
  });
});

describe('caller-shape guard is wired and cannot be silently suppressed (EHAC-2060)', () => {
  it('runs assert-caller-shape.mjs from the pinned gate checkout', () => {
    // Running it from anywhere but .ai-review-gate would execute a copy this repo does not
    // pin, reintroducing the drift class the guard exists to detect.
    expect(source()).toMatch(
      /run: node \.ai-review-gate\/scripts\/ai-review-coverage\/assert-caller-shape\.mjs/,
    );
  });

  it('declares a CALLER_SHAPE_MODE', () => {
    expect(source()).toMatch(/^ {10}CALLER_SHAPE_MODE: (warn|enforce)$/m);
  });

  it('carries NO continue-on-error anywhere in the workflow', () => {
    // The suppressor class. `continue-on-error` makes a FAILING step report green, which is
    // precisely how EHAC-2057 became a gate that could not fail. Warn-vs-enforce is carried
    // by CALLER_SHAPE_MODE and the script's exit code, never by hiding the failure.
    expect(source()).not.toMatch(/continue-on-error:\s*true/);
  });

  it('runs the shape check with if: always()', () => {
    // The caller's shape is exactly what needs reporting when the review DIED. A step with
    // no `if:` defaults to success() and would skip in that case — the same defect that
    // silently disabled the gate-script checkout on every failed review.
    //
    // The slice MUST end at the next step. An earlier version took a fixed 1,200-character
    // window, which ran past this step into "Measure review coverage" — whose own
    // `if: always()` satisfied the assertion. Deleting the line under test changed nothing
    // and the test still passed: a check that could not fail, inside the very suite that
    // exists to forbid checks that cannot fail. It was caught only by deleting the line and
    // watching, and it is the reason this comment is longer than the assertion.
    const yaml = source();
    const idx = yaml.indexOf('- name: Check caller workflow shape');
    expect(idx).toBeGreaterThan(-1);
    const next = yaml.indexOf('\n      - name:', idx + 1);
    const block = yaml.slice(idx, next === -1 ? yaml.length : next);
    expect(block).not.toContain('- name: Measure review coverage'); // slice really is bounded
    expect(block).toMatch(/^ {8}if: always\(\)$/m);
  });
});

describe('every gate checkout executes the called workflow commit', () => {
  it('uses job.workflow_repository and job.workflow_sha in both gate checkouts', () => {
    expect(inspectGateCheckoutIdentity(source())).toEqual([]);
    expect(
      inspectGateCheckoutIdentity(source().replace('ref: ${{ job.workflow_sha }}', 'ref: main')),
    ).toEqual([expect.objectContaining({ code: 'GATE-CHECKOUT-REF' })]);
  });

  it('sparse-checks-out only the gate directory, with credentials not persisted', () => {
    const text = source();
    expect([...text.matchAll(/^ {10}sparse-checkout: scripts\/ai-review-coverage\s*$/gm)]).toHaveLength(2);
    expect([...text.matchAll(/^ {10}repository: \$\{\{ job\.workflow_repository \}\}\s*$/gm)]).toHaveLength(2);
    expect([...text.matchAll(/^ {10}persist-credentials: false\s*$/gm)].length).toBeGreaterThanOrEqual(3);
  });
});

describe('the elek step matches the verified budget model', () => {
  it('pins elek to exactly ELEK_REF_VERIFIED', () => {
    const match = source().match(/uses: EHA-Clinics\/elek@([0-9a-f]{40})/);
    expect(match).not.toBeNull();
    // If these ever diverge the gate reds by design (U1) — but a failing unit test with a
    // clear message beats surprising a PR author.
    expect(match[1]).toBe(ELEK_REF_VERIFIED);
    // EHAC-3622 gap 1: exactly ONE elek step. A second `uses:` at another ref would run elek
    // code nobody vendored or verified, while the first match above still passed. The ref is
    // captured whatever its form (SHA, tag, branch), so `@main` cannot slip past a hex-only
    // pattern. Comments are excluded, so pin history in prose cannot trip it.
    const uses = [...withoutComments(source()).matchAll(/uses:\s*EHA-Clinics\/elek@(\S+)/g)].map((m) => m[1]);
    expect(uses, 'the workflow must pin EHA-Clinics/elek in exactly one step').toEqual([ELEK_REF_VERIFIED]);
  });

  // EHAC-3622 gap 1 (elek #24, eha-v1.8.0). The FINAL synthesis fails over once, on stall or
  // invalid_output, to validator_failover_model. eha_care runs 39038897722 (stall), and
  // 39037993447 and 39080982632 (invalid_output), each lost a council whose every lens was
  // healthy. elek #25 (eha-v1.9.0, EHAC-3644) adds max_turns to those classes. The failover
  // only helps if it is a DIFFERENT model: elek refuses a same-identity
  // value at preflight, which would turn every council red. It must be priced, or max_cost_usd
  // under-counts it. And it must reach elek, or the default is inert.
  it('fails the final synthesis over to a distinct, priced model that elek actually receives', () => {
    const failover = stringInputDefault('validator_failover_model');
    expect(
      modelIdentity(failover),
      'validator_failover_model is the validator model (elek refuses this at preflight)',
    ).not.toBe(modelIdentity(stringInputDefault('validator_model')));
    const priced = stringInputDefault('cost_rates').split(',').map((entry) => modelIdentity(entry.split('=')[0]));
    expect(priced, 'validator_failover_model has no cost_rates entry').toContain(modelIdentity(failover));
    // Forwarded in the elek step's own `with:`, not merely somewhere in the file.
    const step = withoutComments(source()).match(/uses: EHA-Clinics\/elek@[0-9a-f]{40}[\s\S]*?\n {8}with:\n((?: {10}.*\n| *\n)+)/);
    expect(step, 'elek step with: block not found').not.toBeNull();
    const forwards = step[1]
      .split('\n')
      .filter((line) => /^ {10}validator_failover_model: \$\{\{ inputs\.validator_failover_model \}\}\s*$/.test(line));
    expect(forwards, 'the elek step must forward validator_failover_model exactly once').toHaveLength(1);
    expect(failover).toBe('openrouter/z-ai/glm-5.3');
  });

  // EHAC-3622 gap 1. elek only runs the synthesis failover when it can MEASURE the job clock
  // (elek 1af0b35 action.yml validator_failover_model): job_timeout_minutes must reach elek, and
  // the job must be a Linux runner with no `container:` (the clock is read from the runner's
  // Runner.Worker process). Lose any of the three and the default is silently inert: every
  // failed synthesis is still a lost council, behind a configured failover.
  it('keeps the review job able to run the synthesis failover (Linux, no container, job cap forwarded)', () => {
    const review = jobBlock(source(), /^ {4}name: AI Code Review \(/);
    const lines = withoutComments(review.block).split('\n');
    expect(lines.some((l) => /^ {4}runs-on: ubuntu-/.test(l)), 'the review job must run on an ubuntu runner').toBe(true);
    expect(lines.filter((l) => /^ {4}container:/.test(l)), 'the review job must not run in a container').toEqual([]);
    const step = withoutComments(source()).match(/uses: EHA-Clinics\/elek@[0-9a-f]{40}[\s\S]*?\n {8}with:\n((?: {10}.*\n| *\n)+)/);
    expect(step?.[1] ?? '', 'the elek step must forward job_timeout_minutes').toMatch(/^ {10}job_timeout_minutes: \$\{\{ inputs\.job_timeout_minutes \}\}\s*$/m);
  });

  it('gives the elek step `id: review` (Fault 4 — the outputs were unreachable without it)', () => {
    expect(source()).toMatch(/^ {8}id: review\s*$/m);
  });

  it('wires actor_filter through to elek', () => {
    const text = source();
    for (const key of ['actor_filter']) {
      expect(text).toMatch(new RegExp(`^ {6}${key}:\\s*$`, 'm')); // workflow_call input
      expect(text).toMatch(new RegExp(`^ {10}${key}: \\$\\{\\{ inputs\\.${key} \\}\\}\\s*$`, 'm'));
    }
  });

  it('accepts max_council_changed_lines but no longer forwards it', () => {
    // The pinned action no longer declares this input, so forwarding it produced a permanent
    // yellow "unexpected input" annotation on every run. It is still ACCEPTED so that no caller
    // breaks by continuing to pass it, and it was already inert at its '0' default. Both halves
    // are asserted: dropping the input would break callers, and restoring the passthrough would
    // bring the annotation back.
    const text = source();
    expect(text).toMatch(/^ {6}max_council_changed_lines:\s*$/m);
    expect(text).not.toMatch(/^ {10}max_council_changed_lines: \$\{\{ inputs\./m);
  });

  it('no longer carries the superseded pin or its obsolete justification', () => {
    const text = source();
    expect(text).not.toContain('88813716bf744e2666c078d655abef990b7d82aa');
    expect(text).not.toContain('no release tag yet exposes');
  });
});

/**
 * EHAC-2099 — the trigger must not depend on PR-description prose.
 *
 * `detectTrigger` (elek src/github/trigger.ts:11-46) returns null unless `prompt` is
 * non-empty, the phrase is in `triggerText` (the PR BODY on a pull_request event), or a `pi`
 * label is present. Auto-review therefore rode on the caller's PR template containing
 * "@ai-review"; a hand-written body silently skipped review while the job reported pass.
 *
 * These assertions read the YAML because the defect is invisible from the JavaScript: there
 * is no unit test of elek, and the only artefact that decides whether a review happens at
 * all is this one expression.
 */
describe('the elek step forces a trigger on PR events without hijacking comment requests', () => {
  /** The single `prompt:` line passed to the elek step. */
  const promptLine = () => {
    const match = source().match(/^ {10}prompt: (.+?)\s*$/m);
    if (!match) throw new Error('no `prompt:` input is passed to the elek step');
    return match[1];
  };

  it('passes a prompt to elek at all', () => {
    // Without this, a PR whose body lacks the trigger phrase is never reviewed and the
    // check still reports pass. This is the assertion that would have caught #3530.
    expect(() => promptLine()).not.toThrow();
  });

  it('gates the prompt on pull_request, so a reviewer’s own comment text survives', () => {
    // NOT cosmetic. An unconditional prompt wins at run.ts:16-18 on the issue_comment and
    // pull_request_review_comment paths, discarding the words the reviewer actually typed —
    // "@ai-review focus only on X" would silently become the generic sentence, with no
    // symptom anywhere. This is the guard against "simplifying" the conditional away.
    const line = promptLine();
    expect(line).toContain("github.event_name == 'pull_request'");
    // A ternary/`||` fallback, so non-PR events resolve to empty rather than to the sentence.
    expect(line).toMatch(/\|\|\s*''\s*\}\}$/);
  });

  it('asks for a review rather than some unrelated instruction', () => {
    // EHAC-2167 moved the STRING into an input; the step now passes `inputs.prompt`. Assert
    // the input's DEFAULT still asks for a review, so an unset caller is unchanged.
    const decl = source().match(/^ {6}prompt:\n {8}type: string\n {8}default: '([^']*)'/m);
    expect(decl, 'no `prompt` workflow_call input with a string default').not.toBeNull();
    expect(decl[1]).toMatch(/review this pr/i);
  });

  // EHAC-2167 — the gate is NOT caller-controllable. inputs.prompt supplies the text; the
  // event condition decides whether any prompt is sent. Handing that decision to callers is
  // exactly how EHAC-2099 happened, and kemiqa then repeated it for 18 days.
  it('sources the prompt text from the input but keeps the gate in the workflow', () => {
    expect(promptLine()).toBe("${{ github.event_name == 'pull_request' && inputs.prompt || '' }}");
  });

  // EHAC-2167 — ported from eHealthAfrica/.github. Declared AND passed through, or the
  // migration of kemiqa (which passes '900') silently halves its budget.
  it('declares and passes run_timeout_seconds and allowed_bots', () => {
    for (const key of ['run_timeout_seconds', 'allowed_bots']) {
      expect(source(), `${key} is not declared as a workflow_call input`).toMatch(
        new RegExp(`^ {6}${key}:\\n {8}type: string`, 'm'),
      );
      expect(source(), `${key} is declared but never passed to the elek step`).toMatch(
        new RegExp(`^ {10}${key}: \\$\\{\\{ inputs\\.${key} \\}\\}\\s*$`, 'm'),
      );
    }
  });

  it('still passes trigger_phrase, which continues to govern the comment paths', () => {
    expect(source()).toMatch(/^ {10}trigger_phrase: \$\{\{ inputs\.trigger_phrase \}\}\s*$/m);
  });

  it('documents that setting trigger_phrase is necessary but not sufficient', () => {
    // The old description named only the "you forgot to set trigger_phrase" half, which is
    // how the body-text dependency stayed invisible through two EHAC-2057 passes.
    expect(source()).toMatch(/necessary but NOT\s*\n?\s*#?\s*sufficient/);
  });
});

describe('the tests workflow is itself unsuppressed', () => {
  // The file's own header states there is deliberately no error-suppression key anywhere in
  // it. This promotes that PROSE CONTRACT into an EXECUTED assertion.
  //
  // It calls findSuppressionKeys — the same pure function specified in BOTH directions in
  // gate-ref-identity.test.mjs, against a fixture that carries the key (reported), a fixture
  // that carries it COMMENTED OUT (not reported), and this live file. One implementation,
  // two directions. Reading only the live file would establish that the rule does not fire
  // on clean input, which is not evidence that it fires on dirty input.
  it('has no error-suppression key', () => {
    const findings = findSuppressionKeys(readFileSync(TESTS_WORKFLOW, 'utf8'));
    expect(findings.map((f) => f.message)).toEqual([]);
  });

  it('re-proves the fixture-driven red from the shell, not only through Vitest', () => {
    const text = readFileSync(TESTS_WORKFLOW, 'utf8');
    expect(text).toContain('--diff-file scripts/ai-review-coverage/fixtures/pr-3515.diff');
    expect(text).toContain('PARTIAL_SOURCE');
  });

  // R13 — without full history the resolver cannot see the pinned commits, and because a
  // resolution failure is (correctly) a finding, the identity assertion would red for a
  // reason unrelated to pin identity. That is the state in which someone weakens the rule to
  // clear it, so the depth is part of the assertion rather than an incidental setting.
  it('checks out only the revision under test; job context supplies runtime identity', () => {
    const text = readFileSync(TESTS_WORKFLOW, 'utf8');
    expect(text).toMatch(/^ {10}fetch-depth: 1\s*$/m);
  });
});

/**
 * The two job names in this workflow are an OBSERVABILITY INTERFACE CONTRACT: dashboards
 * and automation match the context by name, so renaming one silently fragments telemetry.
 * These checks remain permanently advisory and are not branch-protection requirements.
 *
 * Asserted STRUCTURALLY, as four-space `name:` keys inside a job block. A `grep` for the
 * name would also be satisfied by the several PROSE COMMENTS in this file that discuss the
 * job names, so it could pass with the real job renamed out from under it.
 */
describe('the review job names are unchanged (observability interface contract)', () => {
  const jobNames = () => [...source().matchAll(/^ {4}name: (.+?)\s*$/gm)].map((m) => m[1]);

  it('still declares exactly the two named review jobs', () => {
    expect(jobNames()).toEqual([
      'AI Code Review (${{ inputs.review_strategy }})',
      'AI Review Coverage',
    ]);
  });

  it('each name is a job-block key, not a comment mentioning one', () => {
    // jobBlock walks back to the enclosing `jobs.<id>:` key and throws if there is none, so a
    // name that only appears in prose cannot satisfy this.
    expect(jobBlock(source(), /^ {4}name: AI Review Coverage\s*$/).key).toBe('coverage-gate');
    expect(jobBlock(source(), /^ {4}name: AI Code Review \(/).key).toBe('review');
  });
});

/**
 * README parity — the published interface must match the shipped one.
 *
 * Added 2026-08-16 after an audit found the README documenting 11 of 19 workflow_call
 * inputs, and 2 of those 11 wrong: `max_cost_usd` shown as `0.25` when the workflow had
 * defaulted to `1.00` since the guardrail was widened, and `model` shown as unset when it
 * carries a real default. Eight inputs were absent entirely — including `actor_filter`,
 * whose semantics had JUST been corrected in PR #24, and `allowed_bots`, which flips the
 * actor gate to strict-deny for humans when set alone.
 *
 * That is the same failure family the rest of this file guards, one level up: not a gate
 * that cannot fail, but DOCUMENTATION that cannot be wrong-flagged. A consumer repo
 * configures this workflow from the README; a README that disagrees with the YAML is a
 * silent misconfiguration generator, and every caller inherits it.
 *
 * Dependency-free like the rest of this spec: the inputs block is isolated by indentation
 * rather than parsed with a YAML library, for the reason given in the file header.
 */
describe('the README documents the workflow_call interface accurately', () => {
  const README = join(import.meta.dirname, '..', '..', 'README.md');

  /** Extract `name -> default` for every workflow_call input, by indentation. */
  const workflowInputs = () => {
    const lines = source().split('\n');
    const start = lines.findIndex((l) => /^ {4}inputs:\s*$/.test(l));
    if (start < 0) throw new Error('workflow_call inputs block not found');
    const out = new Map();
    let current = null;
    for (let i = start + 1; i < lines.length; i++) {
      const line = lines[i];
      if (/^ {0,4}\S/.test(line) && line.trim() !== '') break; // dedented out of the block
      const key = line.match(/^ {6}([a-z_]+):\s*$/);
      if (key) {
        current = key[1];
        out.set(current, null);
        continue;
      }
      const def = line.match(/^ {8}default:\s*(.+?)\s*$/);
      if (def && current && out.get(current) === null) {
        out.set(current, def[1].replace(/^'(.*)'$/, '$1'));
      }
    }
    return out;
  };

  /** Extract `name -> documented default` from the README's input table. */
  const readmeRows = () => {
    const rows = new Map();
    const re = /^\|\s*`([a-z_]+)`\s*\|\s*[a-z]+\s*\|\s*([^|]*?)\s*\|/gm;
    for (const m of readFileSync(README, 'utf8').matchAll(re)) {
      rows.set(m[1], m[2].trim().replace(/^`(.*)`$/, '$1'));
    }
    return rows;
  };

  it('documents every workflow_call input', () => {
    const undocumented = [...workflowInputs().keys()].filter((k) => !readmeRows().has(k));
    expect(undocumented, `inputs missing from the README table: ${undocumented.join(', ')}`).toEqual([]);
  });

  it('states the correct default for every input it documents', () => {
    const inputs = workflowInputs();
    const rows = readmeRows();
    const wrong = [];
    for (const [name, actual] of inputs) {
      if (!rows.has(name)) continue;
      const documented = rows.get(name);
      // `(unset)` is the table's way of saying "no default". Four inputs (`actor_filter`,
      // `allowed_bots`, `scope_paths`, `pr_number`) declare `default: ''`, which is
      // functionally unset — a caller that omits them and a caller that passes the empty
      // string are indistinguishable downstream — so both spellings satisfy `(unset)`.
      // Any other value must match byte-for-byte.
      const unset = actual === null || actual === "''" || actual === '';
      if (documented === '(unset)') {
        if (!unset) wrong.push(`${name}: README says unset, workflow defaults to ${actual}`);
        continue;
      }
      if (unset) {
        wrong.push(`${name}: README says ${documented}, workflow declares no default`);
        continue;
      }
      if (documented !== actual) {
        wrong.push(`${name}: README says ${documented}, workflow defaults to ${actual}`);
      }
    }
    expect(wrong, wrong.join('; ')).toEqual([]);
  });

  it('finds a non-trivial number of inputs, so neither assertion can pass vacuously', () => {
    // Both checks above are satisfied by an empty extraction. If the indentation walk or the
    // table regex stops matching, they would go green while checking nothing.
    expect(workflowInputs().size).toBeGreaterThanOrEqual(15);
    expect(readmeRows().size).toBeGreaterThanOrEqual(15);
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════
 * EHAC-2231 — ONE declared tolerance must reach BOTH consumers, and the watchdog must reach
 * elek. These are wiring assertions, not behaviour assertions: the behaviour is proven in
 * assert-review-coverage.test.mjs, and it is worth nothing if the value never arrives.
 *
 * The specific defect being guarded: `max_degraded_lenses` declared and passed to elek but NOT
 * to the asserter would leave the gate on its own default. Every healthy run would still pass,
 * and the two halves would diverge only on the run where the tolerance actually mattered —
 * which is the run nobody is watching.
 * ═══════════════════════════════════════════════════════════════════════════════════════════ */
describe('the stall watchdog and the degradation tolerance are wired end to end', () => {
  for (const key of ['stall_timeout_seconds', 'max_degraded_lenses']) {
    it(`declares ${key} as a workflow_call input with a default`, () => {
      expect(source(), `${key} is not declared as a workflow_call input`).toMatch(
        new RegExp(`^ {6}${key}:\\n {8}type: string`, 'm'),
      );
      expect(source(), `${key} is declared without a default`).toMatch(
        new RegExp(`^ {6}${key}:[\\s\\S]{0,2000}?^ {8}default: '`, 'm'),
      );
    });

    it(`passes ${key} through to the elek step`, () => {
      expect(source(), `${key} is declared but never reaches elek`).toMatch(
        new RegExp(`^ {10}${key}: \\$\\{\\{ inputs\\.${key} \\}\\}\\s*$`, 'm'),
      );
    });
  }

  it('passes the SAME max_degraded_lenses to the producer and to the asserter', () => {
    // Exactly two COUNCIL_MAX_DEGRADED lines, both sourced from the same input expression.
    const passthroughs = [...source().matchAll(/^ {10}COUNCIL_MAX_DEGRADED: (.+?)\s*$/gm)].map((m) => m[1]);
    expect(passthroughs, 'COUNCIL_MAX_DEGRADED must reach BOTH the producer and the asserter').toHaveLength(2);
    expect(new Set(passthroughs).size, 'the two consumers were given DIFFERENT expressions').toBe(1);
    expect(passthroughs[0]).toBe('${{ inputs.max_degraded_lenses }}');
  });

  it('gives COUNCIL_MAX_DEGRADED to the coverage-gate job, not only to the review job', () => {
    const gate = jobBlock(source(), /^ {4}name: AI Review Coverage\s*$/);
    expect(withoutComments(gate.block)).toMatch(/COUNCIL_MAX_DEGRADED: \$\{\{ inputs\.max_degraded_lenses \}\}/);
  });

  it('defaults max_degraded_lenses to 1 — the tolerance consumers already have', () => {
    // Declaring 0 here would revert every consumer of this workflow to unanimity, because
    // assert-review-coverage.mjs has shipped DEFAULT_COUNCIL_MAX_DEGRADED = 1 since the quorum
    // landed. That is the defect EHAC-2231 exists to remove, reintroduced as a side effect.
    expect(source()).toMatch(/^ {6}max_degraded_lenses:[\s\S]{0,3000}?^ {8}default: '1'\s*$/m);
  });

  it('defaults stall_timeout_seconds to 0 — a threshold must be measured, not guessed', () => {
    // A non-zero fleet-wide default would convert healthy slow lenses into false stalls on
    // repositories whose idle telemetry nobody has looked at yet.
    expect(source()).toMatch(/^ {6}stall_timeout_seconds:[\s\S]{0,3000}?^ {8}default: '0'\s*$/m);
  });

  it('keeps the two review job names unchanged (observability contract)', () => {
    // Re-asserted HERE as well as in its own describe because this change touches both jobs'
    // env blocks and dashboards consume the exact emitted context names.
    expect(source()).toMatch(/^ {4}name: AI Review Coverage\s*$/m);
    expect(source()).toMatch(/^ {4}name: AI Code Review \(\$\{\{ inputs\.review_strategy \}\}\)\s*$/m);
  });

  // Deliberately NOT re-asserting "no continue-on-error" here: the canonical check lives in
  // the caller-shape describe above and strips comments first, which this file's prose
  // legitimately contains ("NO `continue-on-error:` here, deliberately"). A second, naive copy
  // of that rule would red on the comment explaining why the rule exists.
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════
 * EHAC-2231 — the job ceiling is adjustable. Default RAISED 30 -> 35 by EHAC-2833 for the
 * retry-aware guard formula; consumers that never opt in are unchanged by GitHub's elapsed-
 * minutes billing, so the default is headroom, not a policy.
 * ═══════════════════════════════════════════════════════════════════════════════════════════ */
describe('the review job ceiling is an input, defaulting to the EHAC-2833 literal', () => {
  it('declares job_timeout_minutes with default 35', () => {
    expect(source()).toMatch(/^ {6}job_timeout_minutes:\n {8}type: number/m);
    expect(source(), 'a default other than 35 would change every consumer silently').toMatch(
      /^ {6}job_timeout_minutes:[\s\S]{0,3000}?^ {8}default: 35\s*$/m,
    );
  });

  it('drives the REVIEW job timeout from that input, not a literal', () => {
    const review = jobBlock(source(), /^ {4}name: AI Code Review \(/);
    expect(withoutComments(review.block)).toMatch(
      /^ {4}timeout-minutes: \$\{\{ inputs\.job_timeout_minutes \}\}\s*$/m,
    );
  });

  it('leaves the coverage-gate job on its own small literal cap', () => {
    // The asserter is a few seconds of Node. Tying it to the council's ceiling would be
    // meaningless, and a 45-minute cap on it would hide a hung gate script.
    const gate = jobBlock(source(), /^ {4}name: AI Review Coverage\s*$/);
    expect(withoutComments(gate.block)).toMatch(/^ {4}timeout-minutes: \d+\s*$/m);
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════
 * EHAC-2280 — three inputs reach elek, and the coverage record becomes a first-class artifact.
 *
 * Written RED against the unchanged workflow and recorded that way before the YAML moved.
 * A workflow invariant that has only ever been observed green is indistinguishable from a
 * tautology, and this repo's own defect history (EHAC-2057) is exactly that shape.
 * ═══════════════════════════════════════════════════════════════════════════════════════════ */
describe('EHAC-2280 — the serial-budget guard and routing knobs reach elek', () => {
  const review = () => jobBlock(source(), /^ {4}name: AI Code Review \(/);

  // THE defect this case exists for: `job_timeout_minutes` has been a workflow_call input
  // since EHAC-2231 and drives `timeout-minutes:`, but it was never forwarded to the action.
  // elek's serial-arithmetic guard (eha-v1.4.0) reads it from its own inputs, so without this
  // line the guard reports `unchecked` on every run in the fleet and the ENFORCING half of
  // AC #4 is inert — a check that is shipped, wired and incapable of firing.
  it('forwards job_timeout_minutes to the elek step, not just to timeout-minutes', () => {
    expect(withoutComments(review().block)).toMatch(
      /^ {10}job_timeout_minutes: \$\{\{ inputs\.job_timeout_minutes \}\}\s*$/m,
    );
  });

  it('declares and forwards openrouter_provider_preferences and reasoning_max_tokens', () => {
    const text = source();
    const block = withoutComments(review().block);
    for (const key of ['openrouter_provider_preferences', 'reasoning_max_tokens']) {
      expect(text, `${key} is not a workflow_call input`).toMatch(
        new RegExp(`^ {6}${key}:\\n {8}type: string`, 'm'),
      );
      expect(block, `${key} is declared but never reaches elek`).toMatch(
        new RegExp(`^ {10}${key}: \\$\\{\\{ inputs\\.${key} \\}\\}\\s*$`, 'm'),
      );
    }
  });

  // Both new inputs must stay UNSET by default. A default here would change behaviour for
  // twelve repos that never opted in — the blast-radius argument the T9 release rested on.
  it('leaves both new inputs unset by default', () => {
    const text = source();
    for (const key of ['openrouter_provider_preferences', 'reasoning_max_tokens']) {
      const decl = text.match(new RegExp(`^ {6}${key}:\\n([\\s\\S]*?)(?=^ {6}[a-z_]+:$)`, 'm'));
      expect(decl, `${key} declaration not found`).not.toBeNull();
      expect(decl[1], `${key} must not carry a default`).not.toMatch(/^ {8}default:/m);
    }
  });
});

/* ═══════════════════════════════════════════════════════════════════════════════════════════
 * EHAC-2833 — the validator roles get their own wall clock and thinking plumbing.
 *
 * The DEFAULTS are the load-bearing part: `validator_run_timeout_seconds` defaults to EMPTY
 * (inherit `run_timeout_seconds` inside elek) and `validator_thinking` to EMPTY (inherit
 * `thinking`). A numeric default for the timeout would move the serial worst case of every
 * default consumer past the job cap — 37 + 2x1200 + 1200 = 3037s against the pre-EHAC-2833
 * 30-minute default — and either refuse every fleet review at preflight or guillotine
 * mid-validator, losing the coverage record. Written RED against the passthroughs first.
 * ═══════════════════════════════════════════════════════════════════════════════════════════ */
describe('EHAC-2833 — validator timeout and thinking reach elek', () => {
  const review = () => jobBlock(source(), /^ {4}name: AI Code Review \(/);

  it('declares and forwards validator_run_timeout_seconds and validator_thinking', () => {
    const text = source();
    const block = withoutComments(review().block);
    for (const key of ['validator_run_timeout_seconds', 'validator_thinking']) {
      expect(text, `${key} is not a workflow_call input`).toMatch(
        new RegExp(`^ {6}${key}:\\n {8}type: string`, 'm'),
      );
      expect(block, `${key} is declared but never reaches elek`).toMatch(
        new RegExp(`^ {10}${key}: \\$\\{\\{ inputs\\.${key} \\}\\}\\s*$`, 'm'),
      );
    }
  });

  it('defaults validator_run_timeout_seconds to EMPTY (inherit), never to a number', () => {
    const decl = source().match(/^ {6}validator_run_timeout_seconds:\n([\s\S]*?)(?=^ {6}[a-z_]+:$)/m);
    expect(decl, 'validator_run_timeout_seconds declaration not found').not.toBeNull();
    expect(decl[1], 'the default must be the empty string — a numeric default would break every un-adopted consumer').toMatch(/^ {8}default: ''\s*$/m);
  });

  it('defaults validator_thinking to EMPTY (inherit), never to a level', () => {
    const decl = source().match(/^ {6}validator_thinking:\n([\s\S]*?)(?=^ {6}[a-z_]+:$)/m);
    expect(decl, 'validator_thinking declaration not found').not.toBeNull();
    expect(decl[1], 'the default must stay empty so thinking inheritance is byte-identical').toMatch(/^ {8}default: ''\s*$/m);
  });
});

describe('EHAC-2280 — the coverage record is uploaded as a first-class artifact', () => {
  const review = () => jobBlock(source(), /^ {4}name: AI Code Review \(/);

  /** The `- name: X` step slice inside a job block, comments included. */
  function stepBlock(block, name) {
    const lines = block.split('\n');
    const hit = lines.findIndex((l) => l.trim() === `- name: ${name}`);
    if (hit < 0) throw new Error(`step "${name}" not found`);
    let end = hit + 1;
    while (end < lines.length && !/^ {6}- name: /.test(lines[end])) end++;
    return lines.slice(hit, end).join('\n');
  }

  // WHY THIS EXISTS. Before it, the coverage record's only post-hoc surface was the RUNNER'S
  // INCIDENTAL ECHO of the COVERAGE_JSON env block in the gate job's log — a side effect of
  // Actions' env rendering, not a resource anyone published. The job summary omits the failure
  // class entirely. Any reader scraping that log reports a PERFECT streak when the echo is
  // absent, which is the vacuous-read defect AC #3 exists to prevent. This makes the record a
  // durable, addressable artifact instead.
  it('writes the record to a file and uploads it, both with if: always()', () => {
    const block = review().block;
    const write = stepBlock(block, 'Persist coverage record');
    const upload = stepBlock(block, 'Upload coverage record');
    for (const [label, step] of [['write', write], ['upload', upload]]) {
      expect(step, `${label} step must run even when the review failed`).toMatch(
        /^ {8}if: always\(\)\s*$/m,
      );
      // `continue-on-error` makes a failing step report GREEN — the mechanism EHAC-2057 was.
      expect(withoutComments(step), `${label} step carries an error suppressor`).not.toMatch(
        /^\s*continue-on-error:/m,
      );
    }
  });

  it('pins actions/upload-artifact to a 40-hex SHA and errors when the file is missing', () => {
    const upload = stepBlock(review().block, 'Upload coverage record');
    expect(upload).toMatch(/uses: actions\/upload-artifact@[0-9a-f]{40}/);
    expect(upload).toMatch(/^ {10}name: ai-review-coverage\s*$/m);
    // Without this, a run that produced no record uploads nothing and reports success —
    // the reader would then see an ABSENT artifact as an ordinary miss rather than a fault.
    expect(upload).toMatch(/^ {10}if-no-files-found: error\s*$/m);
    expect(upload).toMatch(/^ {10}retention-days: \d+\s*$/m);
  });

  // T-2280-04. `${{ }}` interpolated into a `run:` body is a script-injection sink: the
  // expression is substituted textually BEFORE the shell sees it. The record must reach the
  // script through an `env:` variable and be read as "$COVERAGE_JSON".
  it('never interpolates the coverage expression into a run: body', () => {
    const write = stepBlock(review().block, 'Persist coverage record');
    // Anchor on the real `run:` KEY LINE, and strip comments first. Slicing at the first
    // literal "run:" matched this step's own prose explaining the rule — an assertion that
    // reds on the comment justifying it is noise, not a finding.
    const body = withoutComments(write).split('\n');
    const at = body.findIndex((l) => /^ {8}run: /.test(l));
    expect(at, 'the persist step has no run: key').toBeGreaterThan(-1);
    const runBody = body.slice(at).join('\n');
    expect(runBody).not.toContain('steps.coverage.outputs.coverage_json');
    expect(write).toMatch(/^ {10}COVERAGE_JSON: \$\{\{ steps\.coverage\.outputs\.coverage_json \}\}\s*$/m);
    expect(runBody).toContain('"$COVERAGE_JSON"');
  });
});

/**
 * EHAC-2294 — the gate's own README must list the SAME NOT_REVIEWED reasons the code accepts.
 *
 * Added because it had already drifted and nobody noticed. Until 2026-08-25 §4 of
 * `scripts/ai-review-coverage/README.md` said the allowlist held "exactly two entries" while
 * `NOT_REVIEWED_REASONS` held five — EHAC-2060 added two and EHAC-2231 a third, each without
 * touching the prose.
 *
 * That is not a documentation nicety. This list is the ONE branch that exits 0 without a
 * coverage claim, the README is where its members are justified, and the code itself says
 * widening it is an operating-policy decision, not an implementation detail. That decision
 * cannot be taken against a list that does not say what it contains.
 */
describe('the README documents the NOT_REVIEWED allowlist accurately (EHAC-2294)', () => {
  const readmeText = () =>
    readFileSync(join(import.meta.dirname, 'README.md'), 'utf8');

  /** Reasons named as inline code in the README's §4 block. */
  const documented = () => {
    const text = readmeText();
    const start = text.indexOf('### 4. `NOT_REVIEWED` is the single exit-0-without-coverage branch');
    expect(start, 'README §4 heading not found — has it been renamed?').toBeGreaterThan(-1);
    const end = text.indexOf('\n### ', start + 1);
    const section = text.slice(start, end === -1 ? undefined : end);
    return new Set(
      [...section.matchAll(/`([a-z_]+)`/g)]
        .map((m) => m[1])
        .filter((name) => NOT_REVIEWED_REASONS.includes(name)),
    );
  };

  it('names every reason the code accepts', () => {
    const undocumented = NOT_REVIEWED_REASONS.filter((r) => !documented().has(r));
    expect(
      undocumented,
      `NOT_REVIEWED reasons missing from README §4: ${undocumented.join(', ')}`,
    ).toEqual([]);
  });

  it('does not state a count that contradicts the list', () => {
    // The specific way it drifted: a hardcoded "exactly two entries" outliving three additions.
    const section = readmeText();
    const claimed = section.match(/allowlist,\s+\*{0,2}(\w+)\*{0,2}\s+entries/i);
    expect(claimed, 'README §4 no longer states an entry count in the expected form').not.toBeNull();
    const words = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8 };
    const asNumber = words[claimed[1].toLowerCase()] ?? Number(claimed[1]);
    expect(asNumber).toBe(NOT_REVIEWED_REASONS.length);
  });
});


describe('reasoning capability policy reaches every consumer', () => {
  it('keeps the default reasoning map in step with the council roster', () => {
    const modes = JSON.parse(stringInputDefault('openrouter_model_reasoning_modes'));
    const canonical = (id) => id.replace(/^openrouter\//, '');
    const roster = stringInputDefault('review_models').split(',').map((id) => canonical(id.trim()));
    // EHAC-2280: MiMo carries a PER-MODEL budget (object form, elek >= eha-v1.5.0). The number is
    // sized from measured native_tokens_reasoning (see the input's comment); this pins the SHAPE —
    // a budgeted `enabled` entry — so nobody quietly drops the cap or moves it onto the global
    // reasoning_max_tokens, which would replace every lens's control at once.
    // EHAC-2844: the key follows the roster to mimo-v2.6-pro (probed in capped form, 200), keeps
    // the roster's `openrouter/` spelling (elek and reasoning-policy.mjs both strip it) and the
    // same 12000 budget.
    // AMENDED 2026-10-17 (EHAC-3622): mimo left the roster and its capped entry went with it.
    // glm-5.3-flash takes the same form, for runaway reasoning that pi's named thinking does not
    // bound (see the next case).
    expect(modes).toEqual({ 'openrouter/z-ai/glm-5.3-flash': { mode: 'enabled', max_tokens: 4000 } });
    expect(Object.keys(modes).filter((id) => !roster.includes(canonical(id)))).toEqual([]);
  });

  // EHAC-3622 (2026-10-17). glm-5.3-flash's CI failures were reasoning runaway, not routing.
  // Direct probes on the same OpenRouter account with the 45 KB review prompt:
  //  - uncapped through pi: 1.9k-15.7k reasoning tokens and 21-269 s, all on GMICloud;
  //    pi's thinking low still reached 18.7k;
  //  - reasoning.max_tokens 4000: 4/4 in 13-40 s, 472-1151 reasoning tokens, JSON parsed.
  // The cap is what keeps glm on the council. So this case reds if the entry is dropped, if its
  // budget rises above the probed 4000, or if it stops being a per-model budget.
  it('caps glm-5.3-flash reasoning at no more than the probed 4000 tokens', () => {
    const modes = readReasoningModes(stringInputDefault('openrouter_model_reasoning_modes'));
    const glm = modes['z-ai/glm-5.3-flash'];
    expect(glm, 'glm-5.3-flash has no reasoning cap in openrouter_model_reasoning_modes').toBeTypeOf('object');
    expect(glm.mode).toBe('enabled');
    expect(Number.isSafeInteger(glm.max_tokens) && glm.max_tokens > 0, 'cap is not a positive integer').toBe(true);
    expect(glm.max_tokens, 'glm-5.3-flash cap is above the probed 4000').toBeLessThanOrEqual(4000);
  });

  it('forwards the exact action input and the same map to producer and asserter', () => {
    expect(withoutComments(source())).toContain('openrouter_model_reasoning_modes: ${{ inputs.openrouter_model_reasoning_modes }}');
    const passes = [...source().matchAll(/^ {10}OPENROUTER_MODEL_REASONING_MODES: (.+)$/gm)].map((m) => m[1]);
    expect(passes).toEqual(['${{ inputs.openrouter_model_reasoning_modes }}', '${{ inputs.openrouter_model_reasoning_modes }}']);
    const gate = jobBlock(source(), /^ {4}name: AI Review Coverage\s*$/);
    expect(gate.block).toContain('OPENROUTER_MODEL_REASONING_MODES: ${{ inputs.openrouter_model_reasoning_modes }}');
  });
});

/*
 * The streak reader's workflow (EHAC-2280 AC #3). It is not a gate, so the suppression and
 * skip rules above do not apply in the same way — but its IDENTITY and EVIDENCE rules do:
 * it must execute the called commit's copy of the reader, it must not hide a fault, and it
 * must upload what it read so an empty read can never be mistaken for a clean streak.
 */
describe('the AI Review Streak workflow reads records honestly (EHAC-2280 AC #3)', () => {
  const STREAK_WORKFLOW = join(import.meta.dirname, '..', '..', '.github', 'workflows', 'ai-review-streak.yml');
  const streak = () => readFileSync(STREAK_WORKFLOW, 'utf8');

  it('checks out the reader from the called workflow commit — sparse, credentials not persisted', () => {
    expect(inspectGateCheckoutIdentity(streak(), 1)).toEqual([]);
    expect(streak()).toMatch(/^ {10}sparse-checkout: scripts\/ai-review-coverage\s*$/m);
    expect(streak()).toMatch(/^ {10}persist-credentials: false\s*$/m);
  });

  it('carries no error-suppression key', () => {
    expect(findSuppressionKeys(streak())).toEqual([]);
  });

  it('runs the reader from the pinned checkout against the CALLING repository', () => {
    expect(streak()).toMatch(/node \.ai-review-gate\/scripts\/ai-review-coverage\/read-coverage-streak\.mjs/);
    expect(streak()).toMatch(/--repo "\$GITHUB_REPOSITORY"/);
  });

  it('passes inputs through the environment, never interpolated into the run: body', () => {
    const yaml = streak();
    const idx = yaml.indexOf('- name: Read the coverage streak');
    expect(idx).toBeGreaterThan(-1);
    const next = yaml.indexOf('\n      - name:', idx + 1);
    const step = yaml.slice(idx, next === -1 ? yaml.length : next);
    const runIdx = step.indexOf('run: |');
    expect(runIdx).toBeGreaterThan(-1);
    expect(step.slice(runIdx)).not.toContain('${{');
  });

  it('asks for actions: read and contents: read and nothing else', () => {
    const block = streak().match(/^permissions:\n((?: {2}[a-z-]+: [a-z]+\n)+)/m);
    expect(block, 'top-level permissions block not found').not.toBeNull();
    const perms = Object.fromEntries(block[1].trim().split('\n').map((l) => l.trim().split(': ')));
    expect(perms).toEqual({ contents: 'read', actions: 'read' });
  });

  it('uploads the evidence with if: always() and if-no-files-found: error', () => {
    const yaml = streak();
    const idx = yaml.indexOf('- name: Upload streak evidence');
    expect(idx).toBeGreaterThan(-1);
    const step = yaml.slice(idx);
    expect(step).toMatch(/^ {8}if: always\(\)$/m);
    expect(step).toMatch(/^ {10}if-no-files-found: error\s*$/m);
    expect(step).toMatch(/^ {10}name: ai-review-streak\s*$/m);
  });

  it('is a reusable workflow with no schedule of its own — this repository has no councils to read', () => {
    expect(streak()).toMatch(/^ {2}workflow_call:/m);
    expect(withoutComments(streak())).not.toMatch(/^ {2}schedule:/m);
  });

  it('pins every action to a 40-hex SHA', () => {
    const refs = [...withoutComments(streak()).matchAll(/uses: [^@\s]+@(\S+)/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(ref).toMatch(/^[0-9a-f]{40}$/);
  });
});
