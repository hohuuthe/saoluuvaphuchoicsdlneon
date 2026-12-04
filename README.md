# Neon Vault — PostgreSQL backup and restore

A Vietnamese web interface for creating and restoring full PostgreSQL database backups. The static UI is hosted on Cloudflare Pages. A separate Cloudflare Worker backed by a Cloudflare Container runs PostgreSQL 18 `pg_dump`, `pg_restore`, and `psql`.

## What it does

- Creates a compressed PostgreSQL custom archive with `pg_dump`.
- Validates the archive and computes SHA-256 before offering it for download.
- Restores custom archives and complete plain SQL dumps.
- Uploads large files in 8 MiB pieces; the default maximum is 7 GiB.
- Reports job progress and recent PostgreSQL tool output.
- Makes and validates a temporary safety dump of the destination before every restore.
- Runs each restore in a transaction. Replace mode uses PostgreSQL's `pg_restore --clean --if-exists` for objects represented in the archive.
- Uses a short-lived, single-use download ticket so download links do not need the API token.
- Keeps API and database connection strings out of browser storage and application logs.

## Architecture

```text
Browser → Cloudflare Pages static UI → HTTPS → Cloudflare Worker API
                                         └── Durable Object → Cloudflare Container
                                                              ├── pg_dump / pg_restore / psql
                                                              └── temporary archive files
```

The Pages site and API Worker are separate deployments. Containers are needed because Pages Functions and Workers cannot run the PostgreSQL command-line tools themselves. Use a Cloudflare Workers plan that supports Containers. The configured `standard-3` instance has 8 GiB memory and 16 GB disk; the API caps a single archive at 7 GiB and checks free disk before starting a restore.

## Deploy the API

1. Create or choose a Cloudflare account/project with Workers Containers enabled and a Docker-compatible build environment.
2. In `api/wrangler.jsonc`, replace `YOUR-PAGES-PROJECT.pages.dev` with the exact production Pages origin. For a custom domain, use that origin instead.
3. From the `api` directory, install Wrangler and create a long random token:

   ```sh
   npm install
   npx wrangler secret put API_TOKEN
   npx wrangler deploy
   ```

   Wrangler builds the Dockerfile image and publishes the Worker. Docker must be running for a local deploy. Alternatively, connect the API directory to Workers Builds so Cloudflare builds the container image.

4. Keep the resulting Worker URL. The UI asks for this URL and the API token when you open it.

## Deploy the UI to Cloudflare Pages

Connect the repository to a Cloudflare Pages project and use these build settings:

- Root directory: `/` (repository root)
- Build command: `npm run build`
- Build output directory: `dist`

The build copies the static site from `pages/` into `dist/`; it does not install runtime dependencies. Direct Upload or Git integration also work when you upload the contents of `pages/` directly. The Pages site only serves static files; it does not receive database credentials unless the user submits an operation.

If you change the Pages domain, update `ALLOWED_ORIGIN` in `api/wrangler.jsonc` and redeploy the API.

## Use

1. Open the Pages URL.
2. Enter the API Worker URL and `API_TOKEN`, then choose **Kiểm tra kết nối**.
3. For backup, enter a Neon/PostgreSQL connection string. For restore, select a `.dump` archive produced by pg_dump or a complete plain SQL dump, enter the target connection string, and upload.
4. Replace mode asks for the database name and creates a temporary safety archive first. Download the safety archive and the new backup promptly.

Connection strings must allow the Container to connect over TCP. For Neon, use a connection string with SSL enabled (`sslmode=require`). The Container's network access is enabled so it can reach Neon.

## Backup scope and limitations

This backs up one PostgreSQL database. It includes database schema and data, such as tables, functions, triggers, indexes, constraints and supported extension declarations. It does not include Neon project configuration, branches, snapshots, object storage, Neon Auth configuration, global PostgreSQL roles, or role passwords. Ownership and grants are intentionally omitted so restore does not depend on the source role existing in the destination.

Replace mode removes/recreates objects contained in the archive. Extra objects that exist only in the destination are not removed. For a clean, exact target, restore into a newly created empty database.

The Container filesystem is temporary. Jobs and artifacts are held there for up to six hours while the instance remains available; an instance restart or removal can discard them sooner. Download completed files immediately. For durable retention, copy the downloaded archive to your own encrypted storage. This implementation does not promise that every restore will succeed in every environment: extension availability, permissions, network, disk capacity, and PostgreSQL compatibility can affect results. A job is marked successful only after the PostgreSQL tool exits cleanly and the destination responds to a post-restore inventory query.

## Security notes

- Set a long, unique `API_TOKEN` as a Worker secret; do not commit it or enter it into source code.
- Restrict `ALLOWED_ORIGIN` to the Pages origin you control.
- Use HTTPS for both Pages and Worker URLs.
- Database connection strings are submitted to your API Worker over HTTPS and handled in memory for the duration of the job. They are not saved in browser storage or emitted by application logging.
- Anyone holding the API token can run backups and restores against databases they can reach. Keep it private and rotate it if exposed.
- Treat downloaded backups and safety archives as sensitive data.

## Project files

- `pages/`: static Vietnamese interface.
- `api/src/index.mjs`: token/origin protection and Container routing.
- `api/src/server.mjs`: upload, backup, restore, archive validation, SHA-256 and job APIs.
- `api/Dockerfile`: PostgreSQL 18 client tools and Node runtime.
- `api/wrangler.jsonc`: Cloudflare Container Worker configuration.
