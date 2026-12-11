# Move the database and file storage from Supabase to AWS (Cape Town)

Status: design for owner approval, 2026-12-11.

## Intent

Signed-in pages are slow. The API runs on EC2 in `af-south-1` (Cape Town), but its PostgreSQL database is Supabase in `eu-west-1` (Ireland), about 140 ms away per round trip.

PR #96 (live 2026-12-11) cut plain reads from 4 round trips to 1, which brought the public `/health` check from 0.80 s to 0.37 s (median after TLS). Each query still pays one Cape Town–Ireland trip, so a dashboard request still spends about 1 s waiting on the database.

The owner chose to move everything onto AWS in Cape Town: the database to Amazon RDS for PostgreSQL next to the API, and the uploaded files to S3. Each database trip becomes about 1 ms, the database leaves the public internet, and the platform depends on one infrastructure provider instead of two.

Success means:
- The API answers from a database in the same region and availability zone.
- No data is lost.
- The customer-visible outage is one short, announced maintenance window.
- `/health` server time drops to a few milliseconds plus the client's trip.

## Goals

1. **Production database on RDS.** PostgreSQL 17 on Amazon RDS in `af-south-1`.
   - Placement: in the existing default VPC, not publicly accessible, and reachable on 5432 only from the API instance's security group.
   - Connection: TLS required and verified.
2. **Evidence files on S3.** The `evidence-files` objects move from Supabase Storage to a private S3 bucket in `af-south-1`.
   - The API uses the bucket through its EC2 instance role, with no static AWS keys.
3. **Cutover.** A single maintenance window of about 15 minutes or less.
   - All writers are stopped before the final copy, so no write ever lands on both databases.
   - Every table's row count, every sequence's value, and the restricted role's grants and row-level security are verified before traffic returns.
4. **Fallback.** Supabase stays intact and untouched for 7 days.
   - After that: one final encrypted backup, then the owner cancels the Supabase project.
5. **Release tooling.** Backups (`pg_dump` + gpg) and `apply_migration.py` keep working through an SSM port-forwarding tunnel via the API instance.
6. **Measure before and after.** Re-measure `/health` and report against the numbers above.

## Non-goals

- Multi-AZ standby, RDS Proxy, read replicas. Revisit when traffic or uptime needs justify roughly doubling the cost.
- Redis caching. With ~1 ms database trips it would barely help; dropped unless load grows a lot.
- Moving or resizing the scanner, browser or posture workers. They reach the database only through the API.
- Any schema, query or row-level-security change. The app keeps connecting as the restricted `cyphward_app` role.
- Changes to CI. It uses its own disposable local PostgreSQL.

## Anti-goals (failure even if it "works")

- The database reachable from the internet, or a security group open wider than the API's.
- Static AWS access keys on the API host for S3.
- Any lost or duplicated row, or a window where both databases accept writes (split brain).
- `cyphward_app` gaining privileges it doesn't have today, or row-level security disabled anywhere.
- Running the cutover across the 06:00 UTC daily scan or the compliance reminder job.
- Any secret (database passwords, Supabase keys) appearing in the repo, logs, CI output or chat.

## Facts this design rests on (read-only checks, 2026-12-11)

**Production database**
- Supabase PostgreSQL 17.6, database size 22 MB; the app's `public` schema is 8.5 MB across 57 tables.
- 12 connections at the time of checking.
- 35 rows in `supabase_migrations.schema_migrations`, the bookkeeping table `apply_migration.py` writes.

**What the app uses from Supabase**
- Only plain PostgreSQL plus Supabase Storage.
- Sign-in is the app's own (`public` tables). There are no `auth.*` references in the migrations and no Supabase client in the frontend. Realtime, vault, pg_cron and pg_net are not used.
- Extensions it needs: `citext`, `pg_trgm`, `pgcrypto`, `uuid-ossp`, all available on RDS. `pg_stat_statements` is optional.
- Supabase keeps `citext` and `pg_trgm` in `public`, and `pgcrypto` and `uuid-ossp` in an `extensions` schema. The database's `search_path` is `"$user", public, extensions`, and 46 column defaults call those functions unqualified, so RDS gets the same schema and search path.
- All 57 tables have row-level security (none forced), with 57 policies and 13 functions (none security-definer).
- The migrations grant to and revoke from Supabase's roles `anon`, `authenticated` and `service_role`.

**Storage**
- One bucket, `evidence-files` (private), holding 2 objects totalling 65 kB.
- New uploads are behind `EVIDENCE_UPLOADS_ENABLED`, which the owner has kept off. Downloads use `create_signed_url` (`backend/app/api/compliance.py:382`).
- The storage code is a small protocol (`backend/app/storage/base.py`: `put`, `get`, `create_signed_url`, `delete`, `delete_prefix`, `list_objects`) with a Supabase implementation (`storage/supabase.py`, 181 lines).

**AWS, af-south-1**
- `cyphward-api-aws` is `i-03c01051773be8ef7`, a `t3.small` in `af-south-1b`, security group `sg-023bd2c67cdc564c1`, instance profile `cyphward-ec2-ssm-profile`.
- IMDSv2 is required with a hop limit of **1**, so a Docker container on the bridge network cannot reach the instance role yet.
- The scanner (`t3.small`) and browser/posture (`t3.medium`) share `sg-04b6ce92c9919a4a8`. Neither touches the database directly.
- A fourth instance, `pcacc-jigawa`, is **not Cyphward's and must not be touched**.
- There is only the default VPC (`172.31.0.0/16`), with subnets in 1a, 1b and 1c. No RDS instance or S3 bucket exists yet.
- RDS offers PostgreSQL 17.7 to 17.12 here.

**Prices (AWS pricing API, on-demand, single-AZ)**
- `db.t4g.micro`: $0.021/h, about $15.33/month.
- `db.t4g.small`: $0.041/h, about $29.93/month.
- gp3 storage: $0.105/GB-month; at the 20 GB minimum that's about $2.10.
- Automated backups up to the database's size are free.

**Access**
- The local AWS CLI is signed in as the account's **root** user. Moving day-to-day work to an IAM admin identity is recommended but outside this project.
- `session-manager-plugin` is not installed locally.

## Approaches considered

| Approach | Trade-off | Decision |
| --- | --- | --- |
| **Amazon RDS in Cape Town** | About 1 ms database trips; AWS runs backups, point-in-time restore and patching; about $17.5/month | **Chosen by the owner** |
| Self-hosted PostgreSQL on the API `t3.small` | No extra cost and loopback-fast, but the API and database share one machine and we own backups, upgrades and recovery | Rejected: losing customers' compliance records is the costly failure |
| Move the API to Ireland, keep Supabase | Similar latency gain, but keeps two providers and moves the API away from the workers | Rejected by the owner, who wants everything on AWS |
| Redis cache in front of Supabase | Helps only repeat reads within a short TTL; sign-in checks and first loads stay slow | Dropped |

## Design

### Database: Amazon RDS for PostgreSQL

**Instance**
- `db.t4g.micro` (2 vCPU burstable, 1 GiB), the latest PostgreSQL 17 minor.
- It can be resized later with a few minutes' downtime. Today's load is 8.5 MB of data and about 12 connections.

**Placement**
- `af-south-1b`, the API's availability zone, for the lowest latency and no cross-AZ data charges.
- A DB subnet group spanning the three default subnets.
- `PubliclyAccessible=false`.

**Network**
- A new security group, `cyphward-db`, allowing TCP 5432 **only** from `sg-023bd2c67cdc564c1` (the API's group). No CIDR rules.

**Storage**
- gp3, 20 GB, with storage autoscaling up to 100 GB.
- Encrypted at rest with the AWS-managed RDS key.

**Protection**
- Automated backups retained 7 days, which gives point-in-time restore.
- Deletion protection on, and a final snapshot required on delete.
- Automatic minor-version upgrades on.
- Maintenance and backup windows set away from 06:00 UTC.

**Credentials** *(builder check, answered)*
- The master user is named `postgres`, matching Supabase's owner role, so the dumped grants, default privileges (`FOR ROLE postgres`) and future migrations apply unchanged. It gets a password generated locally, **not** RDS-managed. Managed master passwords rotate every 7 days, which would break the release tools.
  - It is used only for migrations, backups and the cutover, through the tunnel.
  - It lives only in the owner's local `~/.cyphward/prod.env` (mode 600) as `DATABASE_URL`. That variable holds Supabase's owner role today, so `apply_migration.py` and the backup recipe keep working unchanged while the tunnel is open.
- `cyphward_app` is a login role with a freshly generated password, which lives only in `/etc/cyphward-api/env` on the API host.

**TLS**
- `rds.force_ssl=1`, which is the default for PostgreSQL 17.
- The API connects with `sslmode=verify-full` against the `af-south-1` RDS CA bundle, which is shipped in the API image. It is a public certificate, verified against AWS's published bundle when added.

**Compatibility roles**
- `anon`, `authenticated`, `service_role` and `supabase_admin` (every role the dumped grants name) are created as `NOLOGIN` roles with no privileges, so the dumped grants and revokes and future migrations apply unchanged. Nothing can log in as them.

### Moving the data

**Copy**
- `pg_dump` of the `public` schema and `supabase_migrations` from Supabase, keeping privileges, row-level-security settings, policies, sequences and default privileges, but not ownership.
- Restored as `postgres` into the RDS database.
- Default privileges that today belong to Supabase's `postgres` role are re-created for `postgres`, so tables created by future migrations get the same grants.

**Verification (scripted, run on both databases and compared)**
- Row count per table.
- Value of every sequence.
- `relrowsecurity` and `relforcerowsecurity` per table.
- Every policy.
- Every grant held by `cyphward_app` (from `aclexplode` on tables, sequences and functions).
- Extension list.

Any difference stops the cutover.

**Rehearsal**
- Run the full copy and verification into RDS while production keeps running on Supabase.
- Start the current API image against the rehearsal copy (on the API host, in a throwaway container on another port) and run its read-only smoke checks.
- Time the whole procedure, then wipe the rehearsal data.

### Files: S3

**Bucket** in `af-south-1`:
- Block Public Access on (all four settings).
- Default encryption SSE-S3, versioning on, a lifecycle rule expiring noncurrent versions after 7 days (deleted files must be gone well within the Privacy page's 30-day deletion promise).
- A bucket policy denying non-TLS requests.

**Access**
- A least-privilege inline policy on the API's instance role (`cyphward-ec2-ssm-role`) allows `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on `arn:aws:s3:::<bucket>/*` and `s3:ListBucket` on the bucket.
- Raise the API instance's IMDSv2 hop limit from 1 to 2 so the container can use that role. This is a metadata setting that doesn't need a restart; IMDSv2 stays required.
- **Role separation** *(builder check, answered)*. Each server has its own role:
  - API: `cyphward-ec2-ssm-role`
  - scanner: `cyphward-scanner-ssm-role`
  - browser and posture host: `cyphward-workers-ssm-role`

  Today the API role has only one inline policy, `cyphward-ec2-ssm-agent-only` (SSM agent actions). After the change, the API container can use those agent actions and this one bucket, and nothing else. It never gets the posture worker's identity or any customer's AWS roles.

**Code**
- A new `backend/app/storage/s3.py` implements the same `Storage` protocol with `boto3`.
- Downloads use presigned GET URLs carrying the download file name (`ResponseContentDisposition`) and the existing `SIGNED_URL_SECONDS` expiry.
- The backend is chosen by configuration, so Supabase storage keeps working until cutover.

**Copy:** the 2 objects move with identical keys, and their sizes and SHA-256 hashes are compared.

### Cutover (one maintenance window)

1. Agree a time with the owner, away from 06:00 UTC, after the customer notice period.
2. Ship the S3 backend and the RDS CA bundle first, as normal PRs with no behaviour change until the configuration switches.
3. **Merge freeze:** no merges to `main` from an hour before the window until it closes. A merge auto-deploys and would restart the API mid-cutover.
4. **In the window:**
   1. Pause scanner claims and wait until no scan is running.
   2. Stop `cyphward-api.service`. Every writer (customers, Inngest jobs, workers) goes through the API, so all writes stop.
   3. **Fence Supabase before the final dump.** Change Supabase's `cyphward_app` password and end any remaining `cyphward_app` sessions, so no stray process can write after the dump. The data stays readable through the owner role for the fallback week.
   4. Take the final dump, restore it, run the verification script and copy the S3 objects.
   5. Switch `DATABASE_URL` and the storage settings in `/etc/cyphward-api/env`, then start the API.
   6. Run the deploy-style health check (database `connected`) and the smoke checks, then resume claims.
   7. The owner signs in and opens the dashboard and the compliance pages.
5. **Rollback:**
   - Until the API reopens on RDS, rollback is restoring the old `DATABASE_URL` and the old Supabase `cyphward_app` password.
   - After writes have landed on RDS, the plan is to fix forward. Rolling back would lose those writes unless they are copied back by hand, so it is only a last resort.

### Customer notice and Privacy page

- **Today's Privacy page:**
  - Section 06 ("Who else touches your data") names **Supabase** as the host of the database, which holds account and scan data.
  - Section 12 promises that customers are notified about significant changes **by email or in the product before the change takes effect**.
- **This move changes that processor and the hosting location:** from Supabase in Ireland to Amazon Web Services in Cape Town, South Africa. AWS already runs the servers. Cyphward sells data-protection readiness, so the promise is kept.
- **The update:**
  - Section 06 says AWS hosts the servers, the database and file storage. Supabase is removed after the fallback week.
  - The policy date changes.
  - A notice goes to organisation owners covering what changes, when, and the maintenance window.
- **Lead time and channel are the owner's call.** The cutover date follows from them.

### Afterwards

- **Remove Supabase settings:** `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` come out of the API env once S3 serves the files.
- **Update the README architecture table,** which is out of date anyway: it says the API is on Render.
- **Update the local release tools and notes:** the backup recipe and `apply_migration.py` connect to `127.0.0.1:<port>` through `aws ssm start-session --document-name AWS-StartPortForwardingSessionToRemoteHost` via the API instance. `session-manager-plugin` is installed per-user, without sudo.
- **CloudWatch alarms**, to an SNS email topic the owner confirms:
  - free storage below 5 GB;
  - CPU credit balance low;
  - connections above 80;
  - no automated backup in 26 hours.
- **Fallback week:** 7 days after cutover, take a final encrypted backup of Supabase with the existing gpg procedure. The owner then cancels the Supabase project (owner action).

## Left to the builder

- The exact AWS CLI calls, the parameter group, and the backup and maintenance window times (within the constraints above).
- The verification script's form.
- How the CA bundle is fetched and pinned.
- The Dockerfile change.
- `boto3` version bounds.
- The S3 tests. Exercise the real protocol behaviour with a local S3-compatible stub or botocore's Stubber; no live AWS in CI.
- The order of the small PRs.
- The bucket name, which must be globally unique; prefix it `cyphward-evidence-files-`.

## Needs the owner

- How far ahead customers are notified, and by which channel (email, in-app, or both). This sets the earliest cutover date.
- The maintenance window time. The owner should be available to sign in and check pages right after.
- The email address for alarm notifications (they confirm the subscription).
- Cancelling Supabase after the fallback week.

## Calls made while writing this design (owner may overrule)

- **Database:** `db.t4g.micro`, single-AZ in `af-south-1b`, 20 GB gp3 autoscaling to 100 GB, 7-day backups, deletion protection.
- **Admin password:** generated locally, not auto-rotated, and kept in the local prod settings file as today.
- **S3 access:** through the API's own instance role. The hop limit goes to 2, which exposes only SSM-agent actions and this bucket to the container.
- **TLS:** verified with the regional RDS CA bundle, shipped in the image.
- **Supabase fence:** password changed and sessions ended before the final dump, not after.
- **Merge freeze** for the window.
- **Redis:** dropped.
