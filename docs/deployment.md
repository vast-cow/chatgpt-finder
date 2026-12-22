# Deploy to Cloudflare Pages

`npm run deploy` builds the site locally and uses Wrangler Direct Upload to publish `dist/` to an existing Cloudflare Pages project. Set `site.basePath` to `/` in `site.config.ts` for Pages. On Linux, deployment uses the same `flock` lock as build and clean and holds it until Wrangler finishes.

## Set up Cloudflare

1. In the Cloudflare dashboard, open **Workers & Pages** and copy the account ID from **Account Details**. [Cloudflare account ID instructions](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/)
2. Install the project dependencies with `npm ci`. Authenticate the bundled Wrangler with `npx wrangler login` for OAuth, or supply `CLOUDFLARE_API_TOKEN` through your environment using a token scoped to the target account with **Cloudflare Pages → Edit**. Keep the API token out of the JSON configuration and Git. [Cloudflare Pages token instructions](https://developers.cloudflare.com/pages/how-to/use-direct-upload-with-continuous-integration/#get-credentials-from-cloudflare)
3. Create a **Pages** project with Direct Upload in the dashboard. You can also run `CLOUDFLARE_ACCOUNT_ID=<ID> npx wrangler pages project create my-chatgpt-finder --production-branch main` after substituting your account ID, project name, and production branch. The deploy command checks that the project exists before building. [Direct Upload setup](https://developers.cloudflare.com/pages/get-started/direct-upload/#create-your-project)
4. Configure and test access for every hostname before uploading archive data. [Protect your archive](#protect-your-archive)

## Configure the deployment target

```sh
cp deploy.config.example.json deploy.config.json
```

Edit `deploy.config.json` at the repository root. Git ignores this file. Use standard JSON with double quotes and omit comments and trailing commas.

| Setting | Meaning |
| --- | --- |
| `accountId` | The 32-character hexadecimal Cloudflare account ID. |
| `projectName` | The existing Pages project name, using lowercase letters, digits, and hyphens and starting with a letter or digit. |
| `branch` | The Pages deployment branch. Use the project's production branch for production, or another branch for a preview. |

The resolved target requires all three values. CLI flags override the corresponding JSON settings. `CLOUDFLARE_ACCOUNT_ID` supplies the account ID when the flag and the file both omit it. The file itself is optional if every required setting is supplied through the other sources. Any values in the file must be valid even when a flag overrides them.

## Validate and deploy

```sh
npm run deploy -- --dry-run
npm run deploy
npm run deploy -- --branch staging
```

The production branch is set on the Pages project. Other branch values create preview deployments and leave the current production deployment in place. Wrangler prints the resulting deployment URL. Use `npm run preview -- --host 127.0.0.1` to inspect the same build locally. [Cloudflare Pages preview deployments](https://developers.cloudflare.com/pages/configuration/preview-deployments/)

| Option | Behavior |
| --- | --- |
| `--account-id <ID>` | Temporarily select an account. |
| `--project-name <NAME>` | Temporarily select another Pages project. |
| `--branch <BRANCH>` | Temporarily select another branch. |
| `--skip-build` | Validate and use the existing `dist/`. Use it only for the build you intend to publish. |
| `--dry-run` | Validate the target and build output locally. Skips project lookup and upload and can be combined with `--skip-build`. |
| `--help` | Show usage. |

Validation checks the required files, search manifest and referenced files, and conservative Pages limits of 20,000 files and 25 MiB per file. The command prints the target, file count, and total size. If a build fails, fix it and rerun the command. A failed build stops deployment even when a previous `dist/` exists. [Cloudflare Pages limits](https://developers.cloudflare.com/pages/platform/limits/)

## Protect your archive

Deployment uploads the entire `dist/` without asking for confirmation. Search indexes and metadata can contain personal information from titles, messages, excerpts, and links. Anyone who can reach the site can request its search files directly.

- **Previews**. In your Pages project settings, enable the Access policy for preview deployments. Restrict the policy to your intended users and verify that both branch aliases and deployment-specific preview URLs require authentication. The Pages toggle covers `*.<project>.pages.dev`. [Preview access settings](https://developers.cloudflare.com/pages/configuration/preview-deployments/#customize-preview-deployments-access)
- **Production**. Follow Cloudflare's procedure to add a separate Access application for `<project>.pages.dev` while keeping the wildcard preview policy. Verify that both hostname scopes are present. [Protect the production Pages hostname](https://developers.cloudflare.com/pages/platform/known-issues/#enable-access-on-your-pagesdev-domain)
- **Custom domains**. Attach the domain to the Pages project, then add it as a hostname in a Cloudflare Zero Trust self-hosted Access application with the intended allow rules. Test that an unauthenticated session cannot open the site or `/search/manifest.json` on each Pages and custom hostname. [Pages custom domains](https://developers.cloudflare.com/pages/configuration/custom-domains/) [Access setup for custom domains](https://developers.cloudflare.com/pages/platform/known-issues/#enable-access-on-your-pagesdev-domain)

When `archive/` contains multiple exports, Finder builds a single combined search index. Every visitor with access to that site can search content from every included export. Build and deploy separate archives to separate protected projects when the audiences differ.

## Local compatibility check

Wrangler is pinned to `4.172.1`. On the validation host, using Node.js `22.23.2` and Linux with glibc `2.34`, `wrangler --version`, `wrangler pages project list --help`, and `workerd --version` all started successfully. Cloudflare supports glibc `2.35` or later on Linux. The upload flow was exercised with a local Wrangler stand-in, and a local dry run validated the existing `dist/`. Live API calls, authentication, and uploads remain unverified on this host. [Wrangler system requirements](https://developers.cloudflare.com/workers/wrangler/install-and-update/#wrangler-system-requirements)
