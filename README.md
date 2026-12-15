# EHA Clinics - Organization Defaults

This repository contains organization-wide defaults and reusable workflows for the EHA-Clinics GitHub organization.

## Reusable Workflows

### `ai-code-review.yml`

AI code review workflow powered by the [EHA-maintained Elek fork](https://github.com/EHA-Clinics/elek)'s **council strategy** over **OpenRouter direct**.

The review and its coverage result are permanently advisory. They provide evidence and feedback,
but are not branch-protection requirements and must not block a merge solely because a provider is
unavailable.

A council defaults to four parallel lenses. A caller can pass `review_lenses: risk,design` for a two-lens council with the same job name. Risk and Operations use DeepSeek V4.1 Flash 1214. Design and Tests use GLM 5.3 Flash, which keeps its 4,000-token reasoning budget. Each lens's next-distinct retry crosses families. MiniMax M3 runs the independent audit, and GLM 5.3 synthesizes the final review. DeepSeek V4.1 Flash 1214 is the audit and synthesis failover. The default is 40 turns per attempt. The OpenRouter request caps total output at 16,384 tokens for these models and uses the default provider price ceiling.

The first caller councils will verify review quality and routing on the new roster. The coverage record includes summed costs across turns and attempts. A repeat links to the completed council in the check summary. Its coverage artifact records the reuse without claiming a new review. The review job reads the prior Actions run and its coverage artifact before accepting a repeat. Callers authorize that read with `actions: read`. A failed API or artifact read runs a fresh council.

The engine talks to models through **OpenRouter direct** (`provider: openrouter`), not the Databricks AI Gateway. OpenRouter is elek's tested path for tool-enabled reasoning models.

**Usage:**

```yaml
jobs:
  review:
    uses: EHA-Clinics/.github/.github/workflows/ai-code-review.yml@<SHA-PIN>
    permissions:
      actions: read
      contents: read
      pull-requests: write
    secrets:
      OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
    with:
      review_strategy: 'council'
      review_models: 'openrouter/deepseek/deepseek-v4.1-flash-1214,openrouter/z-ai/glm-5.3-flash,openrouter/z-ai/glm-5.3-flash,openrouter/deepseek/deepseek-v4.1-flash-1214'
      validator_model: 'openrouter/z-ai/glm-5.3'
      advisor_model: 'openrouter/minimax/minimax-m3'
      validator_review_failover_model: 'openrouter/deepseek/deepseek-v4.1-flash-1214'
      validator_failover_model: 'openrouter/deepseek/deepseek-v4.1-flash-1214'
      thinking: 'high'
      severity_threshold: 'important'
      max_cost_usd: '1.00'
      cost_rates: 'openrouter/deepseek/deepseek-v4.1-flash-1214=0.15:0.60,openrouter/z-ai/glm-5.3-flash=0.0356:0.0784,openrouter/z-ai/glm-5.3=0.0697:1.40,openrouter/minimax/minimax-m3=0.30:1.20'
```

**Inputs:**

| Input | Type | Default | Description |
|-------|------|---------|-------------|
| `review_strategy` | string | `council` | Review strategy: `council` (4 lenses + validator), `crosscheck`, or `solo`. |
| `review_lenses` | string | (unset) | Optional Elek lens IDs, such as `risk,design`. An empty value keeps the full council. |
| `require_head_claim` | boolean | `false` | Require a first-attempt claim on the exact PR head before starting Elek. |
| `review_models` | string | `openrouter/deepseek/deepseek-v4.1-flash-1214,openrouter/z-ai/glm-5.3-flash,openrouter/z-ai/glm-5.3-flash,openrouter/deepseek/deepseek-v4.1-flash-1214` | Risk, Design, Tests and Operations in order. |
| `validator_model` | string | `openrouter/z-ai/glm-5.3` | D-510 synthesis, independent of every lens's first-attempt model. |
| `advisor_model` | string | `openrouter/minimax/minimax-m3` | D-510 independent audit, distinct from the reviewer models and primary validator. Keeps the validator-review budget and uses DeepSeek V4.1 Flash 1214 for audit failover. Empty reuses validator_model; off/none/false/disabled disables it. |
| `validator_review_failover_model` | string | `openrouter/deepseek/deepseek-v4.1-flash-1214` | **EHAC-2522 (elek eha-v1.7.0).** Pinned model the validator-review lane fails over to ONCE when its first attempt ends `invalid_output` or, since elek eha-v1.9.0 (EHAC-3644), `max_turns` (`provider_unavailable` keeps its next-distinct-model failover; `timeout` and `stall` never fail over on this lane). Evidence for `max_turns`: DeepSeek V4 Pro 0813 hit it at 60-61 turns as the advisor on eha_care #4866 (run 39234890907) and eha-care-infra #1206 (run 39243801784), each a runaway loop that breached its council. Must differ from the model that lane runs: `advisor_model` when set, otherwise `validator_model`. Empty disables the failover (elek's own default). **Guard:** a pinned failover makes elek's serial guard require `37 + 3 × run_timeout_seconds` when `validator_run_timeout_seconds` is unset, so a caller at `run_timeout_seconds: 900` needs `job_timeout_minutes` ≥ 46 (or this input set to `''`) before it re-pins. |
| `validator_failover_model` | string | `openrouter/deepseek/deepseek-v4.1-flash-1214` | D-510 synthesis-only failover on the same lens reports, once on stall, invalid_output or max_turns. Must differ from validator_model. Preserves min(validator budget, live job clock minus 60 s), the existing floor and serial guard. A caller setting validator_model to DeepSeek V4.1 Flash must choose another failover or disable it before re-pinning. |
| `thinking` | string | `high` | Requested Pi thinking: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. Enabled-mode models request provider-default reasoning. |
| `max_turns` | number | `40` | Maximum turns per reviewer, audit and synthesis attempt. |
| `severity_threshold` | string | `important` | Minimum severity to post (`info`, `important`, `critical`). |
| `max_cost_usd` | string | `1.00` | Per-PR cost guardrail; elek auto-downgrades council → crosscheck → solo on large diffs to stay within budget. |
| `cost_rates` | string | `openrouter/deepseek/deepseek-v4.1-flash-1214=0.15:0.60,openrouter/z-ai/glm-5.3-flash=0.0356:0.0784,openrouter/z-ai/glm-5.3=0.0697:1.40,openrouter/minimax/minimax-m3=0.30:1.20` | USD per million uncached input and output tokens. Applies when the provider does not report a charge. |
| `mode` | string | `review` | `review` and `review+edit` currently use the same read-only surface. |
| `model` | string | `openrouter/deepseek/deepseek-v4.1-flash-1214` | Single-model override for `solo` strategy; ignored under `council`. |
| `trigger_phrase` | string | `@ai-review` | Comment phrase that triggers an on-demand review. |
| `scope_paths` | string | (unset) | Comma-separated globs limiting which changed files are in scope. Evaluated **inside** this workflow, so an out-of-scope PR reports a green `NOT_REVIEWED` rather than no check run at all. Prefer this over a `paths:` filter on the caller — see the note below the table. |
| `actor_filter` | string | (unset) | Allowlist of **human** actors. **Authoritative and exclusive when set**: `isActorAuthorized` returns the list result and never consults repo permissions, so anyone absent is denied. When unset, falls back to `OWNER`/`MEMBER`/`COLLABORATOR` and then a repo-permission lookup. |
| `openrouter_provider_preferences` | string | (unset) | Routing JSON. The workflow always enforces the shared USD 1.40 prompt and USD 4.40 completion ceilings per million tokens. Caller preferences can lower either limit. |
| `openrouter_model_max_tokens` | string | `{"openrouter/deepseek/deepseek-v4.1-flash-1214":16384,"openrouter/z-ai/glm-5.3-flash":16384,"openrouter/z-ai/glm-5.3":16384,"openrouter/minimax/minimax-m3":16384}` | Per-model ceiling for visible and reasoning output combined. A lower Pi limit is preserved. |
| `skip_repeated_council` | boolean | `true` | Reuse a complete review after a repeat plain `@ai-review` on the same PR head, base and workflow settings. |
| `openrouter_model_reasoning_modes` | string | `{"openrouter/deepseek/deepseek-v4.1-flash-1214":{"mode":"effort","max_tokens":8192},"openrouter/z-ai/glm-5.3-flash":{"mode":"enabled","max_tokens":4000},"openrouter/z-ai/glm-5.3":{"mode":"effort","max_tokens":8192},"openrouter/minimax/minimax-m3":{"mode":"effort","max_tokens":8192}}` | Reasoning mode and budget for each default model. GLM Flash has 4,000 tokens. DeepSeek V4.1 Flash 1214, GLM 5.3 and MiniMax M3 each have 8,192. |
| `reasoning_max_tokens` | string | (unset) | Optional OpenRouter budget replacing both effort and enabled. Controls are mutually exclusive; provider support determines enforcement. A successful request does not prove a hard token ceiling. Any scheduled off/budget conflict fails preflight. Production keeps this unset. |
| `allowed_bots` | string | (unset) | Allowlist of bot actors (`*` permits all). Bot authorship is evaluated independently from human actor trust; without this input, bot-authored PRs report `NOT_REVIEWED`. |
| `job_timeout_minutes` | number | `35` | Wall-clock ceiling for the WHOLE review job — the reviewer wave plus the validator, not one model run. The real bound is serial: `setup + wave_cap + validator_cap`, because lenses run in parallel but the synthesis runs after them. Raised 30 → 35 (EHAC-2833) for the retry-aware guard formula. A job killed by this cap loses the coverage record entirely, so raise it **before** raising `run_timeout_seconds` or `validator_run_timeout_seconds`, never after. |
| `run_timeout_seconds` | string | `600` | Per-run budget for the elek step. Cannot exceed the job's own cap. |
| `validator_run_timeout_seconds` | string | (unset) | **EHAC-2833.** Wall-clock budget for the VALIDATOR roles — the `validator-review` audit lens and the final synthesis. Empty inherits `run_timeout_seconds` (byte-identical to before). The validator is the one role with no degradation tolerance below it: a failed validator discards every healthy lens report, and the 2026-09-21/22 eha_care PR #4235 runs lost exactly that way (900s timeout, streaming continuously, `max_idle 5.4s`). More wall clock is the evidenced remedy; a timeout retry was falsified by measurement and stays forbidden. Callers MUST raise `job_timeout_minutes` FIRST — elek's guard now demands `setup + max(2 x reviewer, 2 x validator-review) + validator` to fit, and refuses to run otherwise. |
| `validator_thinking` | string | (unset) | Thinking level for the final orchestrator only; empty inherits `thinking` (high here). Lowering it is an audit-quality decision and belongs in an evidence-based caller change, not this plumbing. |
| `stall_timeout_seconds` | string | `0` | **Stream-idle watchdog**, passed to elek. Terminates a model run that emits no pi stream event for this long and reports failure class `stall` — which `run_timeout_seconds` alone cannot distinguish from genuinely slow work. `0` disables it. Do not set it from intuition: calibrate from `maxIdleSecondsObserved` on your own successful runs, then use ≥3× the p99 idle gap, well under `run_timeout_seconds`. |
| `max_degraded_lenses` | string | `1` | How many **reviewer** lenses may fail while the review still counts. Passed to elek *and* to the coverage gate, which evaluate it independently and fail closed on drift. Never tolerated at any value: a failed validator/validator-review run, a wiped reviewer panel, an unclassifiable failed run, or a value not below the reviewer count. A degraded council passes with a warning and a prominent public coverage notice naming every dropped lens. A missing test-integrity lens requires a separate targeted test review for clinical or test-heavy changes. Invalid values resolve to `0` (strict). |
| `disable_mcp` | string | `0` | Emergency compatibility switch. `1` disables MCP and inline PR comments; keep the supported default `0`. |
| `max_council_changed_lines` | string | `0` | **RETIRED 2026-08-15 — accepted but no longer forwarded.** The pinned elek no longer declares this input, so passing it produced a permanent yellow "unexpected input" annotation. Kept only so existing callers do not break; setting it has no effect. |
| `prompt` | string | `Please review this PR for correctness, security, and potential issues.` | The review instruction, so a repo can shape its own review. Only honoured on `pull_request` events — a caller cannot inject a prompt on an on-demand run. |
| `pr_number` | number | (unset) | Target PR for on-demand runs, where the event carries no PR context. |

> **`workflow_dispatch` is not a review path.** elek rejects the event outright
> (`Unsupported event: workflow_dispatch`) before any model call, so a dispatch cannot be used to
> green-prove a change. Use `@ai-review` on a live PR, or close/reopen to force a genuine run.

> **Do not add a `paths:` filter to a caller.** A paths-filtered workflow never dispatches on an
> out-of-scope PR, so no check run is created and "not applicable" is indistinguishable from a broken
> integration. Use `scope_paths` instead: it turns "out of scope" into an explicit green
> `NOT_REVIEWED` result while still skipping the model call.

**Secrets:**

| Secret | Required | Description |
|--------|----------|-------------|
| `OPENROUTER_API_KEY` | Yes | Dedicated AI-review system key, supplied as an organization secret only to audited caller repositories. |

### `ai-review-streak.yml`

Reads the council's coverage records **back**. Every `ai-code-review.yml` run persists its
coverage record as the `ai-review-coverage` artifact; this reusable workflow runs
`scripts/ai-review-coverage/read-coverage-streak.mjs` against the calling repository's own runs
and writes a job summary with: the count of consecutive councils with no `timeout`-class attempt
(EHAC-2280 AC #3), the `elek_status: healthy` streak, a failure-class census over physical
attempts, per-model serving-endpoint and reasoning-token distributions (the numbers any
reasoning cap must be sized from), diff-size-vs-outcome buckets, and configured-roster drift.

It is observability, not a gate. The only non-zero exits are **faults** — a completed review run
with no record, an unreadable record, or an empty read — because each means the coverage contract
broke, and a "perfect streak" computed over them is a measurement that cannot come out badly.

It is reusable rather than scheduled here because the artifacts live on the *consumer's* runs and
only the consumer's `GITHUB_TOKEN` can read them without a new cross-repo secret.

**Usage** (weekly, in the consumer repository):

```yaml
name: AI Review Streak
on:
  schedule:
    - cron: '17 6 * * 1'
  workflow_dispatch:
permissions:
  contents: read
  actions: read
jobs:
  streak:
    uses: EHA-Clinics/.github/.github/workflows/ai-review-streak.yml@<SHA-PIN>
```

| Input | Default | Description |
|-------|---------|-------------|
| `limit` | `'40'` | Newest N caller runs to inspect, merged across the listed workflows. |
| `workflows` | `'ai-code-review.yml,ai-review-on-demand.yml'` | Caller workflow files whose runs carry the artifact. |

The same script runs locally for a one-off read: `GH_TOKEN=… node scripts/ai-review-coverage/read-coverage-streak.mjs --repo EHA-Clinics/eha_care --limit 40 --entries entries.json`; `--from-entries entries.json` re-analyses a saved read offline.

## Adopting in a New Repo

1. **Grant the secret.** Add the repository to the selected-repository visibility of the dedicated organization `OPENROUTER_API_KEY`; do not create a shadow repository secret.
2. **Add a caller workflow.** Create `.github/workflows/ai-code-review.yml` in your repo with a single `review` job that references the shared workflow at a full commit SHA pin (`@<SHA-PIN>`) and passes the council `with:` inputs above.
3. **(Optional) Add `.elek.yml`.** Drop a repo-local `.elek.yml` to set `knowledge_paths`, `ignore_paths`, and `instructions` so the council reads your standards and skips generated/fixture files.
4. **Open a test PR.** Open a small PR and confirm the council posts one tracking comment with the four lenses running in parallel before finalizing the SHA pin org-wide. The automatic caller should omit `actor_filter` so trusted repository permissions remain authoritative; reserve a static allowlist for repositories that intentionally need stricter access.

## Failure taxonomy — read this before diagnosing a red

Each red has a DIFFERENT owner and remedy. Conflating them is how a validator
timeout was diagnosed as a quorum failure (EHAC-2833, 2026-09-22):

| Signal | Meaning | Owner / remedy |
|--------|---------|----------------|
| `U7` "a validator role did not succeed" | The `validator-self-review` audit lens or the final synthesis failed. **Not a quorum event** — `max_degraded_lenses` never tolerates it, and (outside 404) the lane does not retry. All four reviewer lenses may have succeeded; the verdict is still discarded. | A `timeout` that streamed continuously means the validator had not finished — raise `validator_run_timeout_seconds` (EHAC-2833) and the job cap with it. A 404 fails over once automatically. Repeated degradation is a defect to chase, not a steady state. |
| `U7` quorum (reviewer lenses above tolerance) | Too many REVIEWER lenses failed. | Distinct from the validator case above; retry policy and `max_degraded_lenses` govern it. |
| `U4` | The reviewed branch tip ≠ the PR head SHA — a push raced the review. | Stays RED. Re-run `@ai-review` at the current head. The streak reader counts stale-head councils so the race window is measured, not guessed. |
| `PARTIAL_SOURCE` / `ABSENT` | The packer could not fit whole files into the prompt budget — the model reviewed fragments. | Per-repo `.elek.yml` `exclude_paths` for generated/vendor/data trees. Never exclude production source to green the gate. |
| `U1` | Elek pin drift between the workflow's `uses:` pin and the gate's verified ref. | Move ALL pin artifacts atomically (uses:, ELEK_REF, ELEK_REF_VERIFIED, coverage-gate-tests.yml literal, diff-context manifest, fixtures). |
| `council_policy_breached` in the review job | Elek's own policy verdict (validator failed / panel wiped / unclassifiable run / reviewer losses above tolerance). | The gate's U7 re-derives the same verdict independently; fix the underlying run, not the tolerance. |

## Cost

The `max_cost_usd` guardrail bounds each review. Actual spend varies with diff size and model output; use the emitted coverage record and OpenRouter usage when evaluating the GLM 5.3 Flash trial.

## Security

- All actions are pinned to full commit SHAs.
- Workflows run with least privilege: `contents: read`, `pull-requests: write` only.
- The AI reviewer cannot approve, merge, or close PRs (structural guarantee via the MCP server).
- Only the secret **name** `OPENROUTER_API_KEY` is referenced here; no secret value ever appears in a workflow or this README.
- The review job checks out the **PR head** (`refs/pull/N/head`) and asserts it is the head the API reported, on every event, so the reviewers' tools read the code under review (DL-20261023-445). A `pull_request` run therefore reviews the head and no longer the merge ref. A PR tree that carries `.ai-review-gate`, the path reserved for the gate scripts, is refused.

### Fork pull requests

The head is checked out into a job that holds `OPENROUTER_API_KEY`, so the first step of the review job refuses untrusted triggers before anything of the PR is on disk (DL-20261023-460). Each refusal fails the job with an `::error::` that names the reason; it is never reported as a skip.

| Trigger | Runs when |
|---------|-----------|
| `pull_request`, `workflow_dispatch` | the PR head repository is the base repository |
| `issue_comment`, `pull_request_review_comment` | as above, **and** the comment's `author_association` is exactly `OWNER`, `MEMBER` or `COLLABORATOR` |
| any other event on a PR (including `pull_request_target`) | never |

A pull request from a fork, or from a deleted fork, is refused on every event. A maintainer who has **read the whole diff** and accepts running it in a job with the review secret can review it from a branch of the base repository:

```bash
gh pr checkout <N>                                   # fetches the fork head
git push origin HEAD:refs/heads/review/fork-pr-<N>   # a branch the base repository owns
gh pr create --draft --base <base> --head review/fork-pr-<N> --title "review: fork PR #<N>"
# mark it ready (or comment @ai-review on it), read the council, then close it and delete the branch
```

The copy is reviewed under the maintainer's own write access, which is the point: the decision to trust that code was made by someone who read it.

## See Also

- [EHA Care Monorepo](https://github.com/EHA-Clinics/eha_care)
- [EHA Care Infra](https://github.com/EHA-Clinics/eha-care-infra)

### Reasoning-mode evidence

> **EHAC-3622 (2026-10-17):** GLM 5.3 Flash keeps its measured 4,000-token reasoning
> budget in `enabled` mode. The notes below record why MiMo used the same mode
> with a 12,000-token budget before it left the council.

MiMo was configured with `enabled` because its catalog exposes reasoning without named-effort
selection. `thinking: high` records the caller's request; MiMo's effective control is
`provider-default`, not named high effort. A token budget, when deliberately configured, takes
precedence over both modes. Off preserves Pi's existing payload in effort mode and omits reasoning
in enabled mode; omission does not prove that a default-on or mandatory model stops reasoning.

The shared workflow forwards the same mode map to Elek, the coverage producer, and the asserter.
Configured runs carry sanitized reasoning controls on every logical run and physical attempt,
including provider failures and failover. The job summary displays requested thinking, configured
mode, and effective control. U9 fails closed on missing or inconsistent telemetry or a producer/gate
mode-map mismatch. Historical summaries without a configured map remain parseable; a new configured
run cannot silently fall back to that legacy interpretation. Raw reasoning is never retained.

For enabled-mode models, Elek also sends the unchanged output limit as top-level `max_tokens`.
MiMo rejects Pi's `max_completion_tokens` alias under the existing strict parameter policy.
This output limit is separate from `reasoning_max_tokens`, which remains unset in production.

MiMo carried a **per-model** reasoning budget in the default map until EHAC-3622 (`{"mode":"enabled","max_tokens":12000}`,
elek ≥ eha-v1.5.0). It bounds the one model that has no named-effort control without touching the
others, which the global input cannot do. It was sized from the coverage records — 35 MiMo councils,
p99 6,106 native reasoning tokens — via `scripts/ai-review-coverage/read-coverage-streak.mjs`, and
U9 fails the gate if MiMo's telemetry does not show `max-tokens` at that number.
