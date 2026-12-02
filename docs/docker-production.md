# Reservio Production Docker

This production stack is intentionally separate from `docker-compose.yml`. It uses separate production volumes, does not publish PostgreSQL or Redis ports, and does not run database migrations automatically.

## 1. Prepare configuration and secrets

```powershell
Copy-Item .\.env.production.example .\.env.production
notepad .\.env.production
node .\scripts\generate-production-secrets.mjs
```

Set `CORS_ORIGINS` to the exact browser origins used by the deployed frontend. The generated `secrets` directory contains a PostgreSQL bootstrap-admin password, separate runtime-app and migrator database passwords, a Redis password, and a new Ed25519 key pair; do not copy development JWT keys into production and do not commit `.env.production` or `secrets/`.

The generated password values are hexadecimal so they can safely be embedded in the internal database and Redis URLs. On first initialization, the init script creates two non-superuser roles. `MIGRATOR_DB_USER` owns the database and application schema and is used only by the migration container. `APP_DB_USER` is the runtime role used by API and Worker and receives only schema USAGE, table SELECT/INSERT/UPDATE/DELETE, and sequence USAGE/SELECT/UPDATE. Default privileges grant those same runtime permissions to objects created later by the migrator. The Worker does not receive JWT signing keys. Only the PostgreSQL container receives the bootstrap-admin password. The init script runs only when PostgreSQL initializes an empty data directory. Changing database role names or passwords later requires an explicit SQL credential-rotation procedure; changing secret files alone does not change credentials stored in an existing database. The Redis ACL file grants the default user the command and key access required by the current BullMQ integration.

## 2. Validate and build without starting containers

```powershell
docker compose --env-file .env.production -f docker-compose.prod.yml config --quiet
if ($LASTEXITCODE -ne 0) { throw "Production Compose configuration is invalid" }

docker compose --env-file .env.production -f docker-compose.prod.yml build api worker migrate
if ($LASTEXITCODE -ne 0) { throw "Production image build failed" }
```

The API and Worker images use separate build and production-dependency stages. Prisma Client is generated inside the Linux build stage, so the Windows query-engine binary from the developer machine is never copied into the Linux images. The final API and Worker containers run as the unprivileged `node` user, use a read-only root filesystem, drop Linux capabilities, and receive credentials from mounted secret files.

## 3. Start the isolated production database and Redis

```powershell
docker compose --env-file .env.production -f docker-compose.prod.yml up -d postgres redis
docker compose --env-file .env.production -f docker-compose.prod.yml ps
```

These services use the production Compose project's own named volumes. They do not use the development Compose volumes. PostgreSQL and Redis are reachable only on the internal Docker network; neither publishes a host port.

## 4. Apply migrations manually

Review backups and the target database before running this command. It runs `prisma migrate deploy` against the PostgreSQL service in this production Compose project only:

```powershell
docker compose --env-file .env.production -f docker-compose.prod.yml --profile migrate run --rm migrate
```

Migrations are deliberately not part of the normal `up` lifecycle. Do not use `migrate dev` or `migrate reset` in production.

## 5. Start the application

```powershell
docker compose --env-file .env.production -f docker-compose.prod.yml up -d api worker
docker compose --env-file .env.production -f docker-compose.prod.yml ps
docker compose --env-file .env.production -f docker-compose.prod.yml logs --tail 100 api worker
```

The API binds to `127.0.0.1:3302` by default, suitable for a reverse proxy running on the host. Change `API_PUBLISH_PORT` if that port is already occupied. Keep the loopback bind when the proxy is on the same host. PostgreSQL and Redis must remain unpublished.

## 6. Operational notes

- Use HTTPS at the reverse proxy and configure its request-rate limiting; the API container exposes HTTP internally.
- ``/ready`` has an application limit of 30 requests per minute. It skips the Redis limiter only when Redis is unavailable, consistent with Redis being optional for readiness.
- The booking-create and public-availability routes intentionally retain ``skipOnError: true`` so PostgreSQL-backed booking/availability behavior can continue during a Redis outage. This means the reverse proxy must independently rate-limit ``POST /api/v1/bookings`` to at most 20 requests/minute per client IP and availability requests ending in ``/availability`` to at most 120 requests/minute per client IP. Do not expose ``/ready`` publicly; allow only the local proxy or monitoring source.
- Back up the production PostgreSQL volume and test restore procedures before accepting real bookings.
- Protect the host `secrets/` directory with host-level access controls. Docker Compose file-backed secrets are mounted read-only into the containers; on Linux, the generator creates a private directory and readable secret files for the isolated containers.
- Rotate PostgreSQL and Redis credentials by coordinating the secret files with service restarts. Rotate the Ed25519 key pair with a planned token invalidation/rollover procedure; replacing it immediately invalidates tokens signed by the old private key.
- `docker-compose.yml`, the development Dockerfiles, and development volumes are not modified by this production stack.
- A successful image build and Compose validation do not prove a production deployment. Verify backups, reverse-proxy TLS, DNS, firewall rules, monitoring, and a restore drill in the actual hosting environment.
