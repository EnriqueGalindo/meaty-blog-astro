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
#     *-app-secret ones and the scheduler's GitHub token (not the project, so
#     the Contentful secrets stay out of reach). Exceptions for X (SOCIAL-27):
#     social-x-app-secret is readable, and social-x-refresh-token can also be
#     replaced, because X replaces it on every use;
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
#
# The token-refresh workflow (SOCIAL-22) runs in the environment `token-refresh`
# (also main only). Its subject gets the custom role socialTokenRefresher, made
# here, on each secret in REFRESHED_SECRETS only: read the token, add a version,
# update the expires-at annotation, list and destroy old versions. Nothing else.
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
REFRESH_ENV=token-refresh
REFRESH="${SUBJECTS}/repo:${REPO}:environment:${REFRESH_ENV}"
REFRESH_ROLE=socialTokenRefresher
REFRESH_PERMISSIONS=secretmanager.secrets.get,secretmanager.secrets.update,secretmanager.versions.access,secretmanager.versions.add,secretmanager.versions.list,secretmanager.versions.destroy
# Tokens the refresh job may rotate. Each must exist before this script runs.
REFRESHED_SECRETS="social-threads-access-token social-x-refresh-token"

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
# The scheduler's GitHub token (SOCIAL-29) is read only by Cloud Scheduler, and
# the Anthropic key (SOCIAL-34) only by local commands: CI may see their
# metadata (the token-expiry job), never their values.
NOT_FOR_CI="social-github-dispatch-token social-anthropic-api-key"
for secret in $secrets; do
  if [[ " $NOT_FOR_CI " != *" $secret "* ]]; then
    run gcloud secrets add-iam-policy-binding "$secret" --project "$PROJECT" \
      --member "$MAIN" --role roles/secretmanager.secretAccessor --condition None \
      --format none
  fi
  run gcloud secrets add-iam-policy-binding "$secret" --project "$PROJECT" \
    --member "$EXPIRY" --role roles/secretmanager.viewer --condition None \
    --format none
done

# A GitHub environment deployable from main only. PUT is idempotent; adding the
# branch policy again answers 422, which means it is already there.
ensure_main_only_environment() {
  local env=$1 out
  run gh api -X PUT "repos/${REPO}/environments/${env}" --silent --input - <<'JSON'
{"deployment_branch_policy": {"protected_branches": false, "custom_branch_policies": true}}
JSON
  if ! out=$(gh api -X POST "repos/${REPO}/environments/${env}/deployment-branch-policies" \
    -f name=main -f type=branch --silent 2>&1); then
    if [[ "$out" == *"HTTP 422"* ]]; then
      echo "Environment ${env} already limited to main."
    else
      echo "$out" >&2
      exit 1
    fi
  fi
}
ensure_main_only_environment "$EXPIRY_ENV"
ensure_main_only_environment "$REFRESH_ENV"

# The refresh role: created once, then kept in step with REFRESH_PERMISSIONS.
if gcloud iam roles describe "$REFRESH_ROLE" --project "$PROJECT" --format none 2>/dev/null; then
  run gcloud iam roles update "$REFRESH_ROLE" --project "$PROJECT" --permissions "$REFRESH_PERMISSIONS" --quiet --format none
else
  run gcloud iam roles create "$REFRESH_ROLE" --project "$PROJECT" --stage GA \
    --title "Social token refresher" \
    --description "Refresh a social platform token in Secret Manager (meaty-blog-astro SOCIAL-22)" \
    --permissions "$REFRESH_PERMISSIONS" --format none
fi
for secret in $REFRESHED_SECRETS; do
  run gcloud secrets add-iam-policy-binding "$secret" --project "$PROJECT" \
    --member "$REFRESH" --role "projects/${PROJECT}/roles/${REFRESH_ROLE}" --condition None \
    --format none
done

# X (SOCIAL-27): its refresh token is replaced every time it is used, so the
# publish job on main must store the new one: the refresh role, on that secret
# only. The X app is a confidential client, so refreshing also needs its client
# secret: the one app secret CI may read, on main only.
ROTATED_BY_MAIN="social-x-refresh-token"
APP_SECRETS_FOR_MAIN="social-x-app-secret"
for secret in $ROTATED_BY_MAIN; do
  run gcloud secrets add-iam-policy-binding "$secret" --project "$PROJECT" \
    --member "$MAIN" --role "projects/${PROJECT}/roles/${REFRESH_ROLE}" --condition None \
    --format none
done
# The weekly refresh job (SOCIAL-28) refreshes the X token too, so it reads the
# same app secret.
for secret in $APP_SECRETS_FOR_MAIN; do
  if gcloud secrets describe "$secret" --project "$PROJECT" --format none 2>/dev/null; then
    for member in "$MAIN" "$REFRESH"; do
      run gcloud secrets add-iam-policy-binding "$secret" --project "$PROJECT" \
        --member "$member" --role roles/secretmanager.secretAccessor --condition None \
        --format none
    done
  fi
done

# A conditional binding needs policy version 3, which
# `gcloud storage buckets add-iam-policy-binding` does not request, so edit the
# policy directly: read it, add the binding if missing, write it back. The
# etag read with it makes the write fail rather than clobber a concurrent change.
# Runs on main may write under two prefixes, each its own binding: the social
# ledger, and the signals the panel's collectors gather (SOCIAL-38).
grant_prefix() {
  local prefix=$1 title=$2 policy status=0
  local expression="resource.name.startsWith('projects/_/buckets/${BUCKET}/objects/${prefix}')"
  policy=$(mktemp)
  gcloud storage buckets get-iam-policy "gs://${BUCKET}" --format json >"$policy"
  python3 - "$policy" "$MAIN" "$expression" "$prefix" "$title" <<'PY' || status=$?
import json, sys
path, member, expression, prefix, title = sys.argv[1:]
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
        "title": title,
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
    10) echo "Grant on gs://${BUCKET}/${prefix} already present." ;;
    *) echo "Could not prepare the bucket policy (exit $status)." >&2; rm -f "$policy"; exit 1 ;;
  esac
  rm -f "$policy"
}
grant_prefix "$LEDGER_PREFIX" social-ledger-only
grant_prefix signals/ signals-only

echo "Done. Check from GitHub: run the 'Social access check' workflow on main."
