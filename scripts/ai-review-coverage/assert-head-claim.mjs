import { pathToFileURL } from 'node:url';

const BOT = 'github-actions[bot]';
const MARKER = /^<!-- cos-council-head-v1 pr=([1-9]\d*) head=([0-9a-f]{40}) run=([1-9]\d*) -->$/;

export async function assertHeadClaim({ env, fetchImpl = fetch }) {
  const { PR_NUMBER: pr, REPOSITORY: repo, VERIFIED_HEAD: head, RUN_ID: run, RUN_ATTEMPT: attempt } = env;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '') || !/^[1-9]\d*$/.test(pr ?? '') ||
      !/^[0-9a-f]{40}$/.test(head ?? '') || !/^[1-9]\d*$/.test(run ?? '') || attempt !== '1') {
    throw new Error('Council requires a first-attempt claim on a verified PR head.');
  }
  if (!env.GH_TOKEN) throw new Error('The GitHub claim token is missing.');
  const headers = { authorization: `Bearer ${env.GH_TOKEN}`, accept: 'application/vnd.github+json' };
  const request = async (path) => {
    const response = await fetchImpl(`https://api.github.com/repos/${repo}/${path}`, { headers, signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`Could not verify the council head claim (HTTP ${response.status}).`);
    return response.json();
  };
  const current = await request(`pulls/${pr}`);
  if (current.state !== 'open' || current.draft !== false || current.head?.sha !== head) {
    throw new Error('The claimed PR head is no longer open, ready and current.');
  }
  const claims = [];
  for (let page = 1; ; page += 1) {
    if (page > 100) throw new Error('Could not finish reading the council head claims.');
    const entries = await request(`issues/${pr}/comments?per_page=100&page=${page}`);
    if (!Array.isArray(entries)) throw new Error('Could not read the council head claims.');
    for (const entry of entries) {
      if (entry.user?.login !== BOT || entry.user.type !== 'Bot') continue;
      const marker = MARKER.exec(String(entry.body ?? '').split('\n', 1)[0]);
      if (marker?.[1] === pr && marker[2] === head) claims.push(marker[3]);
    }
    if (entries.length < 100) break;
  }
  if (claims.length !== 1 || claims[0] !== run) {
    throw new Error('This run does not own the unique council claim on the verified PR head.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await assertHeadClaim({ env: process.env });
}
