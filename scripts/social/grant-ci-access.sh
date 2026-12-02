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

run gcloud storage buckets add-iam-policy-binding "gs://${BUCKET}" \
  --member "$MAIN" --role roles/storage.objectUser \
  --condition "title=social-ledger-only,description=Only objects under ${LEDGER_PREFIX},expression=resource.name.startsWith('projects/_/buckets/${BUCKET}/objects/${LEDGER_PREFIX}')" \
  --format none

echo "Done. Check from GitHub: run the 'Social access check' workflow on main."
