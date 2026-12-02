// The GitHub issue calls the social alerts need (SOCIAL-15, SOCIAL-18), over
// the REST API with the workflow's GITHUB_TOKEN (`issues: write`).
//
// Each alerting check keeps at most one open issue per subject, found again by
// a hidden marker in the issue body; `issueMarker`/`markerKey` build and read it.

/** `<!-- <kind> key=<key> -->`, appended to every issue a check opens. */
export const issueMarker = (kind, key) => `<!-- ${kind} key=${key} -->`;

/** The key in an issue body's marker for `kind`, or undefined. */
export function markerKey(kind, body) {
  const m = new RegExp(`<!-- ${kind} key=(\\S+) -->`).exec(body ?? '');
  return m?.[1];
}

/** Open issues with a label, by marker key (the first issue wins for a key). */
export async function openIssuesByKey(github, label, kind) {
  const byKey = new Map();
  for (const issue of await github.listOpenIssues(label)) {
    const key = markerKey(kind, issue.body);
    if (key && !byKey.has(key)) byKey.set(key, issue);
  }
  return byKey;
}

/**
 * @param {{ repo: string, token: string, fetchImpl?: typeof fetch }} opts
 */
export function githubIssues({ repo, token, fetchImpl = fetch }) {
  async function api(method, path, body) {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`GitHub ${method} ${path} failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  }
  return {
    /** @returns {Promise<{ number: number, title: string, body: string }[]>} */
    async listOpenIssues(label) {
      const issues = await api('GET', `/issues?state=open&labels=${encodeURIComponent(label)}&per_page=100`);
      return issues.filter((i) => !i.pull_request);
    },
    createIssue: (issue) => api('POST', '/issues', issue),
    updateIssue: (n, fields) => api('PATCH', `/issues/${n}`, fields),
    comment: (n, body) => api('POST', `/issues/${n}/comments`, { body }),
  };
}
