Find the public PRODUCTION base URL of the API in this repository: the address its users send requests to, such as `https://api.acme.com` or `https://acme.com/api`.

This is a read-only search, and you have only tools that read (Read, Glob, Grep). Read files and nothing else: do not run the app, do not run any hosting or cloud CLI (`vercel`, `render`, `fly`, `netlify`, `railway`, `heroku`, `gh`, `aws`, `gcloud`, `kubectl`...), do not make network requests, and do not create, edit or delete any file.

**IMPORTANT: NEVER read `.env` or any `.env.*` file other than a template (`.env.example`, `.env.sample`, `.env.template`), NEVER read key or credential files (`.npmrc`, `.netrc`, `*.pem`, `*.key`, anything under `.git/`, `.ssh/` or `.aws/`), NEVER read anything outside this repository, and NEVER read files inside `node_modules/`.** Those reads are refused. Templates such as `.env.example` are fine. Never repeat a secret (a key, token or password) in your answer, whatever file it was in.

A quick scan of the usual places has already run. What it found:

{{known}}

Those may be wrong or incomplete. Look further, where a person who knew this codebase would look:

- Deploy and infrastructure config: `vercel.json`, `render.yaml`, `fly.toml`, `netlify.toml`, `railway.json`, `app.json`, `Procfile`, `wrangler.toml`, `serverless.yml`, Dockerfiles and compose files, Terraform, Pulumi, Helm charts and Kubernetes ingress, deploy scripts, and `.github/workflows/` deploy steps.
- Docs: the README and anything under `docs/`, especially example requests (`curl`, `fetch`, an SDK snippet).
- Client code and tests that call the API: SDKs, API clients, end-to-end and smoke tests, Postman or Bruno collections, and any constant or default that holds a base URL.
- Config that names the deployed host: CORS allow-lists, OAuth callback and redirect URLs, webhook URLs, cookie domains, sitemap and robots files, email templates that link back to the app.
- Environment variable names and defaults (`API_URL`, `BASE_URL`, `NEXT_PUBLIC_*_URL`, `PUBLIC_URL`...) in templates and in code such as `process.env.API_URL || 'https://...'`.

Rules for what counts:

- Only an `https://` address on a public hostname. Never `localhost`, an IP address, a container or service name, a `.local` or `.internal` name, or a tunnel such as ngrok.
- Production only. A staging, preview, development, sandbox or per-branch address is not the answer; if that is all you find, report it with `"environment": "staging"`.
- It must be THIS project's own address. Not a third-party API the code calls (Stripe, OpenAI, GitHub...), not a documentation or marketing site unless the API is served from it, and not a placeholder such as `example.com` or `your-domain.com`.
- Every candidate needs a file in this repository in which its hostname appears, written out. Do not infer a hostname from a project or service name (for example, do not turn a service called `acme-api` into `acme-api.onrender.com` unless that hostname is written in a file), and do not answer from memory of what a company's domain probably is.
- Keep a path only if the API is mounted under it (`https://acme.com/api`). Do not add one that the file does not show.
- If you cannot find one, say so. No answer is better than a wrong one.

Reply with ONLY a JSON object, at most three candidates, most likely first:

```json
{
  "candidates": [
    { "url": "https://api.acme.com", "file": "infra/prod/ingress.yaml", "environment": "production" }
  ]
}
```

`file` is the path, relative to the repository root, of the file in which the hostname appears. `environment` is `"production"`, `"staging"` (anything that is not production), or `"unknown"`. If you found nothing, reply with `{ "candidates": [] }`.
