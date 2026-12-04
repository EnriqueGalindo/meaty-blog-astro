# Signals panel (private)

A private web page, for Enrique only, that will show what is worth his
attention around the blog: experiment ideas, conversations worth joining, and
later the blog's analytics (Jira epic SOCIAL-36). It never posts or replies
anywhere.

## Where it lives and who gets in (SOCIAL-37)

- **Cloud Run** service `meatyblog-panel` in project `meatyblog`, region
  `us-central1`, built from this folder. It scales to zero, so it costs
  nothing while nobody is looking.
- **Identity-Aware Proxy (IAP)**, enabled directly on the service, asks for a
  Google sign-in and lets in only the account granted
  `roles/iap.httpsResourceAccessor`: Enrique's. The project is inside the
  Google Cloud organization, so IAP's Google-managed sign-in covers that
  account with no consent screen to set up.
- **The server checks again.** Google's IAP docs say apps must verify IAP's
  signed header (`x-goog-iap-jwt-assertion`: ES256, issuer
  `https://cloud.google.com/iap`, audience
  `/projects/<number>/locations/us-central1/services/meatyblog-panel`) rather
  than trust the plain email header. `iap.mjs` does that on every request, and
  `server.mjs` then compares the email with `PANEL_ALLOWED_EMAIL`, so even a
  misconfigured IAP shows nothing to anyone else.
- It runs as `panel-runtime@`, which has no roles yet. Later cards grant it
  read access to the signals store and nothing more.

## Deploy

```bash
pnpm panel:deploy
```

`scripts/panel/deploy.sh` needs a current `gcloud auth login` with owner rights
on `meatyblog`. It sets up the IAP API, IAP's service agent and the two
service accounts the first time, then deploys this folder from source (Cloud
Build, with `panel-build@` because the org policy blocks the default service
account's grants), and grants the one account access. The allowed account is
`PANEL_ALLOWED_EMAIL`, or the account `gcloud` is signed in as; it is set on
the service, never written to the repository. Rerun it to redeploy.

## Cost

Cloud Run at one user's traffic stays inside its free tier, and IAP directly
on Cloud Run needs no load balancer. Each deploy runs a short Cloud Build job,
also within the free tier at this pace.

## Test

`pnpm test` runs `panel/*.test.mjs`: token checks (forged, foreign, expired,
wrong audience), the allowed-account check and the page.
