#!/usr/bin/env bash
# Grant GitHub Actions on `main` keyless access to the social secrets and the
# ledger (SOCIAL-14). Safe to rerun: each grant is added only if missing. Rerun
# it after creating a new social-* secret, since grants are per secret.
#
# Needs a current `gcloud auth login` with owner rights on meatyblog.
#
# Who gets access: the Workload Identity Federation *subject* for workflow runs
# on main, `repo:EnriqueGalindo/meaty-blog-astro:ref:refs/heads/main`. GitHub
# sets that subject only for runs on the main branch; pull requests get
# `...:pull_request` and other branches `...:ref:refs/heads/<branch>`, so they
# are refused. The provider already maps google.subject = assertion.sub, so
# nothing about the provider changes. Caveat: a job that names a GitHub
# `environment:` gets the subject `...:environment:<name>` instead, which this
# grant does not cover.
#
# What it gets:
#   - roles/secretmanager.secretAccessor on each social-* secret except
#     *-app-secret ones (not the
#     project, so the Contentful secrets stay out of reach);
#   - roles/storage.objectUser on the content bucket, conditioned to objects
#     under social-ledger/ (reads of everything else already come from the
#     repository-wide objectViewer grant the build uses).
#
# The token-expiry workflow (SOCIAL-15) runs in the GitHub environment
# `token-expiry`, so its subject is `...:environment:token-expiry`. That subject
# gets roles/secretmanager.viewer on each social-* secret: metadata such as the
# expires-at annotation, never values. The environment is created here and
# limited to deployments from main. This part also needs `gh` signed in with
# admin rights on the repository.
set -euo pipefail

PROJECT=meatyblog
PROJECT_NUMBER=200509562639
POOL=github-pool
REPO=EnriqueGalindo/meaty-blog-astro
BUCKET=meatyblog-content
LEDGER_PREFIX=social-ledger/

SUBJECTS="principal://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL}/subject"
MAIN="${SUBJECTS}/repo:${REPO}:ref:refs/heads/main"
EXPIRY_ENV=token-expiry
EXPIRY="${SUBJECTS}/repo:${REPO}:environment:${EXPIRY_ENV}"

run() {
  printf '+ %s\n' "$*"
  "$@"
}

# Secrets ending in -app-secret (a platform app's own secret, such as
# social-threads-app-secret) are used only by local setup commands and are never
# granted to CI.
secrets=$(gcloud secrets list --project "$PROJECT" --filter='name~^projects/.*/secrets/social-' --format='value(name.basename())' \
  | grep -v -- '-app-secret$' || true)
if [[ -z "$secrets" ]]; then
  echo "No social-* secrets in $PROJECT; nothing to grant on Secret Manager." >&2
fi
for secret in $secrets; do
  run gcloud secrets add-iam-policy-binding "$secret" --project "$PROJECT" \
    --member "$MAIN" --role roles/secretmanager.secretAccessor --condition None \
    --format none
  run gcloud secrets add-iam-policy-binding "$secret" --project "$PROJECT" \
    --member "$EXPIRY" --role roles/secretmanager.viewer --condition None \
    --format none
done

# The token-expiry environment, deployable from main only. PUT is idempotent;
# adding the branch policy again answers 422, which means it is already there.
run gh api -X PUT "repos/${REPO}/environments/${EXPIRY_ENV}" --silent --input - <<'JSON'
{"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
JSON
if ! out=$(gh api -X POST "repos/${REPO}/environments/${EXPIRY_ENV}/deployment-branch-policies" \
  -f name=main -f type=branch --silent 2>&1); then
  if [[ "$out" == *"HTTP 422"* ]]; then
    echo "Environment ${EXPIRY_ENV} already limited to main."
  else
    echo "$out" >&2
    exit 1
  fi
fi

# A conditional binding needs policy version 3, which
# `gcloud storage buckets add-iam-policy-binding` does not request, so edit the
# policy directly: read it, add the binding if missing, write it back. The
# etag read with it makes the write fail rather than clobber a concurrent change.
EXPRESSION="resource.name.startsWith('projects/_/buckets/${BUCKET}/objects/${LEDGER_PREFIX}')"
policy=$(mktemp)
trap 'rm -f "$policy"' EXIT
gcloud storage buckets get-iam-policy "gs://${BUCKET}" --format json >"$policy"
status=0
python3 - "$policy" "$MAIN" "$EXPRESSION" "$LEDGER_PREFIX" <<'PY' || status=$?
import json, sys
path, member, expression, prefix = sys.argv[1:]
with open(path) as f:
    policy = json.load(f)
bindings = policy.setdefault("bindings", [])
for b in bindings:
    if (b.get("role") == "roles/storage.objectUser" and member in b.get("members", [])
            and b.get("condition", {}).get("expression") == expression):
        sys.exit(10)  # already granted
bindings.append({
    "role": "roles/storage.objectUser",
    "members": [member],
    "condition": {
        "title": "social-ledger-only",
        "description": f"Only objects under {prefix}",
        "expression": expression,
    },
})
policy["version"] = 3
with open(path, "w") as f:
    json.dump(policy, f)
PY
case $status in
  0) run gcloud storage buckets set-iam-policy "gs://${BUCKET}" "$policy" --format none ;;
  10) echo "Ledger grant on gs://${BUCKET} already present." ;;
  *) echo "Could not prepare the bucket policy (exit $status)." >&2; exit 1 ;;
esac

echo "Done. Check from GitHub: run the 'Social access check' workflow on main."
