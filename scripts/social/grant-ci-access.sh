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
#   - roles/secretmanager.secretAccessor on each social-* secret (not the
#     project, so the Contentful secrets stay out of reach);
#   - roles/storage.objectUser on the content bucket, conditioned to objects
#     under social-ledger/ (reads of everything else already come from the
#     repository-wide objectViewer grant the build uses).
set -euo pipefail

PROJECT=meatyblog
PROJECT_NUMBER=200509562639
POOL=github-pool
REPO=EnriqueGalindo/meaty-blog-astro
BUCKET=meatyblog-content
LEDGER_PREFIX=social-ledger/

MAIN="principal://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL}/subject/repo:${REPO}:ref:refs/heads/main"

run() {
  printf '+ %s\n' "$*"
  "$@"
}

secrets=$(gcloud secrets list --project "$PROJECT" --filter='name~^projects/.*/secrets/social-' --format='value(name.basename())')
if [[ -z "$secrets" ]]; then
  echo "No social-* secrets in $PROJECT; nothing to grant on Secret Manager." >&2
fi
for secret in $secrets; do
  run gcloud secrets add-iam-policy-binding "$secret" --project "$PROJECT" \
    --member "$MAIN" --role roles/secretmanager.secretAccessor --condition None \
    --format none
done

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
