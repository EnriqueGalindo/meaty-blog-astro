#!/usr/bin/env bash
# Deploy the private signals panel (SOCIAL-37) to Cloud Run behind
# Identity-Aware Proxy, and make sure only one Google account can open it.
# Safe to rerun: every step is idempotent, and rerunning redeploys the code.
#
#   scripts/panel/deploy.sh            (or: pnpm panel:deploy)
#
# Needs a current `gcloud auth login` with owner rights on meatyblog. The
# allowed account is PANEL_ALLOWED_EMAIL, else the account gcloud is signed in
# as; it is never written to the repository.
#
# What it sets up, once:
#   - the IAP API and IAP's service agent;
#   - panel-runtime@: the identity the panel runs as. It may read the ranked
#     signals (objects under signals/items/) and read and write Enrique's
#     choices (signals/state.json) in the content bucket, and nothing else
#     (SOCIAL-41);
#   - panel-build@: builds the container from panel/ (roles/run.builder), since
#     the org policy blocks the default service account's automatic grants.
# Every run: deploys panel/ from source with IAP on and unauthenticated access
# off, lets IAP invoke the service, and grants the one account IAP access.
set -euo pipefail

PROJECT=meatyblog
REGION=us-central1
SERVICE=meatyblog-panel
ROOT=$(cd "$(dirname "$0")/../.." && pwd)

run() {
  printf '+ %s\n' "$*"
  "$@"
}

NUMBER=$(gcloud projects describe "$PROJECT" --format='value(projectNumber)')
ALLOWED=${PANEL_ALLOWED_EMAIL:-$(gcloud config get-value account 2>/dev/null)}
if [[ -z "$ALLOWED" ]]; then
  echo "No account to allow: set PANEL_ALLOWED_EMAIL or run gcloud auth login." >&2
  exit 1
fi
RUNTIME_SA="panel-runtime@${PROJECT}.iam.gserviceaccount.com"
BUILD_SA="panel-build@${PROJECT}.iam.gserviceaccount.com"
IAP_AGENT="service-${NUMBER}@gcp-sa-iap.iam.gserviceaccount.com"
AUDIENCE="/projects/${NUMBER}/locations/${REGION}/services/${SERVICE}"

run gcloud services enable iap.googleapis.com --project "$PROJECT"
run gcloud beta services identity create --service=iap.googleapis.com --project "$PROJECT" --format none

ensure_sa() {
  local name=$1 title=$2
  if ! gcloud iam service-accounts describe "${name}@${PROJECT}.iam.gserviceaccount.com" --project "$PROJECT" --format none 2>/dev/null; then
    run gcloud iam service-accounts create "$name" --project "$PROJECT" --display-name "$title" --format none
  fi
}
ensure_sa panel-runtime "Signals panel (Cloud Run runtime)"
ensure_sa panel-build "Signals panel (Cloud Build)"
run gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:${BUILD_SA}" \
  --role roles/run.builder --condition None --format none

# The panel's bucket access, as conditional bindings (policy version 3, so the
# policy is edited directly, as grant-ci-access.sh does for CI).
BUCKET=meatyblog-content
bucket_grant() {
  local role=$1 title=$2 expression=$3 policy status=0
  policy=$(mktemp)
  gcloud storage buckets get-iam-policy "gs://${BUCKET}" --format json >"$policy"
  python3 - "$policy" "serviceAccount:${RUNTIME_SA}" "$role" "$title" "$expression" <<'PY' || status=$?
import json, sys
path, member, role, title, expression = sys.argv[1:]
with open(path) as f:
    policy = json.load(f)
bindings = policy.setdefault("bindings", [])
for b in bindings:
    if b.get("role") == role and member in b.get("members", []) and b.get("condition", {}).get("expression") == expression:
        sys.exit(10)
bindings.append({"role": role, "members": [member], "condition": {"title": title, "expression": expression}})
policy["version"] = 3
with open(path, "w") as f:
    json.dump(policy, f)
PY
  case $status in
    0) run gcloud storage buckets set-iam-policy "gs://${BUCKET}" "$policy" --format none ;;
    10) echo "Bucket grant ${title} already present." ;;
    *) echo "Could not prepare the bucket policy (exit $status)." >&2; rm -f "$policy"; exit 1 ;;
  esac
  rm -f "$policy"
}
bucket_grant roles/storage.objectViewer panel-signals-read \
  "resource.name.startsWith('projects/_/buckets/${BUCKET}/objects/signals/items/')"
bucket_grant roles/storage.objectUser panel-state-write \
  "resource.name == 'projects/_/buckets/${BUCKET}/objects/signals/state.json'"

run gcloud run deploy "$SERVICE" --project "$PROJECT" --region "$REGION" \
  --source "$ROOT/panel" \
  --build-service-account "projects/${PROJECT}/serviceAccounts/${BUILD_SA}" \
  --service-account "$RUNTIME_SA" \
  --no-allow-unauthenticated --iap \
  --max-instances 1 --memory 256Mi --cpu 1 \
  --set-env-vars "PANEL_AUDIENCE=${AUDIENCE},PANEL_ALLOWED_EMAIL=${ALLOWED}" \
  --quiet

run gcloud run services add-iam-policy-binding "$SERVICE" --project "$PROJECT" --region "$REGION" \
  --member "serviceAccount:${IAP_AGENT}" --role roles/run.invoker --format none
run gcloud iap web add-iam-policy-binding --project "$PROJECT" --region "$REGION" \
  --resource-type cloud-run --service "$SERVICE" \
  --member "user:${ALLOWED}" --role roles/iap.httpsResourceAccessor --condition None --format none

URL=$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" --format 'value(status.url)')
echo "Done. The panel is at ${URL} (sign in with ${ALLOWED%%@*}@…)."
