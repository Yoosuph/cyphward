# Supabase → AWS (Cape Town) Database and File Storage Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move Cyphward's production PostgreSQL from Supabase (eu-west-1) to Amazon RDS in af-south-1, and its evidence files from Supabase Storage to S3, with one short maintenance window and no data loss.

**Architecture:**
- Ship the app-side support first, with no behaviour change: an S3 storage backend chosen by configuration, a storage copy tool, a secret-safe env-override tool, the RDS CA bundle, and a database comparison tool.
- Then build the AWS resources, rehearse the full copy while production runs, and cut over in one window.
- Supabase stays fenced but intact for a week.

**Tech Stack:** FastAPI, psycopg 3, psycopg_pool, boto3 (new in the API image), AWS CLI (RDS, EC2, S3, IAM, SSM), PostgreSQL 17 (RDS) with the local 18.7 client tools, pytest, and botocore Stubber.

**Spec:** `docs/superpowers/specs/2026-12-11-aws-database-migration-design.md`

## Global Constraints

**AWS placement**
- Region `af-south-1`.
- API instance `i-03c01051773be8ef7` (`t3.small`, `af-south-1b`), security group `sg-023bd2c67cdc564c1`, role `cyphward-ec2-ssm-role`.
- VPC `vpc-097b990dc1539ad63`; subnets `subnet-015a7cd32d5ae4ccb` (1a), `subnet-0f7ac34bb9d171c28` (1b), `subnet-0b273e1cc67594efa` (1c).
- Never touch instance `pcacc-jigawa` (`i-01f12a3122fc3b1fa`). It is not Cyphward's.

**RDS settings**
- Identifier `cyphward-db`, class `db.t4g.micro`, engine `postgres` at the newest 17.x offered (17.12 on 2026-12-11).
- Storage: gp3 20 GB with max-allocated 100 GB; AZ `af-south-1b`; `--no-publicly-accessible`; `--storage-encrypted`.
- Backups retained 7 days; `--deletion-protection`; `--auto-minor-version-upgrade`.
- Master user `postgres`, with its password generated locally (not `--manage-master-user-password`). Database name `cyphward`.

**Database security group**
- `cyphward-db`: TCP 5432 inbound **only** from `sg-023bd2c67cdc564c1`, with no CIDR rules.

**S3**
- Bucket `cyphward-evidence-files-<8 random hex>` with all four Block Public Access settings on.
- SSE-S3 default encryption, versioning on, noncurrent versions expire after **7 days**, and a bucket policy denying `aws:SecureTransport=false`.

**TLS and image paths**
- App connections use `sslmode=verify-full` with `sslrootcert=/opt/render/project/src/backend/certs/rds-af-south-1-bundle.pem`. That path is the image's `WORKDIR` plus the repo path.

**Secrets**
- Secrets never go in the repo, command lines, SSM command parameters or outputs, CI logs, or chat.
- Locally they live in mode-600 files under `~/.cyphward/`. They reach the host only through a transient SSM SecureString parameter read by `backend/app/ops/env_overrides.py`, which is deleted after use.

**Behaviour switch**
- Nothing changes in production until `/etc/cyphward-api/env` is switched at cutover.
- `EVIDENCE_STORAGE_BACKEND` defaults to Supabase.

**Window rules**
- The maintenance window avoids 06:00 UTC.
- No merges to `main` from 1 hour before the window until it closes.
- **Customer-visible steps (Tasks 9 and 10) wait for the owner's answers:** notice lead time and channel, window time, and alert email.

**Process**
- Every commit ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- PR bodies end with `🤖 Generated with [Claude Code](https://claude.com/claude-code)`.
- Merge only with an independent APPROVE and green CI on the exact head, using `--match-head-commit`.

## Review Focus

1. **Version skew.** A pg_dump 18.7 archive restored into PostgreSQL 17 on RDS must load with `--exit-on-error`. Every TOC entry excluded to make it load becomes a recorded ruling (Task 8).
2. **App role privileges and RLS.** These must be identical on RDS. The comparison tool's diff is the gate: any difference blocks the cutover (Tasks 5 and 8).
3. **Unqualified extension functions.** 46 column defaults call extension functions without a schema, so they must resolve for `cyphward_app` on RDS. Rehearsal inserts and deletes a row as `cyphward_app` through a default (Task 8).
4. **Download names.** File names with non-ASCII characters or quotes must produce a valid `Content-Disposition` in presigned S3 URLs (test in Task 1).
5. **Instance-role credentials.** These must reach the API container after the hop-limit change (probe in Task 7). Secrets must never be printed by the env tool (test in Task 3).

---

### Task 1: S3 storage backend, chosen by configuration

**Files:**
- Create: `backend/app/storage/s3.py`
- Modify: `backend/app/storage/__init__.py`, `requirements.txt`
- Test: `backend/tests/test_storage_s3.py`

**Interfaces:**
- Produces:
  - `S3Storage(bucket: str, *, client=None, region: str = "af-south-1")`, implementing the `Storage` protocol from `backend/app/storage/base.py`;
  - `S3Storage.from_env() -> S3Storage`, reading `EVIDENCE_S3_BUCKET` (required) and `AWS_REGION` (default `af-south-1`);
  - `get_storage()` choosing by `EVIDENCE_STORAGE_BACKEND`: `""` or `"supabase"` gives `SupabaseStorage`, `"s3"` gives `S3Storage`, anything else raises `StorageNotConfigured`.

- [ ] **Step 1: Write the failing tests.** Use botocore `Stubber` on a real `boto3.client("s3", region_name="af-south-1", aws_access_key_id="test", aws_secret_access_key="test")`, with no network.
  - `test_put_never_overwrites`: expects `put_object` with `Bucket`, `Key`, `Body`, `ContentType`, `CacheControl="no-store"`, `IfNoneMatch="*"`. A stubbed `PreconditionFailed` (412) raises `StorageError`.
  - `test_get_reads_bytes_and_enforces_limit`:
    - a `StreamingBody` of 5 bytes with `max_bytes=5` returns the bytes;
    - `ContentLength=6` with `max_bytes=5` raises `StorageError` without reading;
    - `NoSuchKey` raises `StorageObjectNotFound`.
  - `test_delete_missing_is_not_an_error`.
  - `test_list_objects_is_folder_scoped_and_paginates`:
    - prefix `"org/1"` lists `org/1/a` and `org/1/b` across two pages and never `org/10/x` (the request carries `Prefix="org/1/"`);
    - it returns `StoredObject(path, LastModified.timestamp())`.
  - `test_delete_prefix_batches_and_reports_errors`:
    - three keys give one `delete_objects` with `Quiet=True` and a return of 3;
    - an `Errors` entry in the response raises `StorageError`.
  - `test_signed_url_is_regional_and_names_the_download`:
    - the host is `<bucket>.s3.af-south-1.amazonaws.com`, and the query has `X-Amz-Expires=60` and `response-content-disposition` decoding to exactly `attachment; filename="R_sum_ _x_.pdf"; filename*=UTF-8''R%C3%A9sum%C3%A9%20%22x%22.pdf` for `Résumé "x".pdf`;
    - the ASCII fallback replaces non-ASCII characters, `"` and `\` with `_`; `filename*` is RFC 5987 percent-encoding with `safe=""`.
  - `test_errors_never_leak_response_text`: a `ClientError` with message `"secret-body"` raises `StorageError` whose text doesn't contain `secret-body`.
  - `test_get_storage_selects_backend`:
    - `EVIDENCE_STORAGE_BACKEND=s3` plus `EVIDENCE_S3_BUCKET=b` gives an `S3Storage`;
    - unset (with the Supabase vars set) gives a `SupabaseStorage`;
    - `"ftp"` raises `StorageNotConfigured`;
    - `s3` without a bucket raises `StorageNotConfigured`.
- [ ] **Step 2: Run** `python3 -m pytest backend/tests/test_storage_s3.py -q`. Expected: it fails with `ModuleNotFoundError: backend.app.storage.s3` (or boto3 missing). Install boto3 locally first.
- [ ] **Step 3: Add the dependency.** Add `boto3>=1.35.10,<2` to `requirements.txt` (S3 conditional writes, `IfNoneMatch` on `PutObject`, arrived in botocore 1.35.x, August 2024; 1.44.23 is current). Verify: `python3 -c "import botocore.session as b; print('IfNoneMatch' in b.get_session().get_service_model('s3').operation_model('PutObject').input_shape.members)"` prints `True`. Raise the floor if the oldest allowed version lacks it.
- [ ] **Step 4: Implement `S3Storage`.**
  - Client config: `Config(region_name=region, signature_version="s3v4", s3={"addressing_style": "virtual"}, connect_timeout=5, read_timeout=30, retries={"max_attempts": 3, "mode": "standard"})`.
  - Reuse `MAX_LIST_OBJECTS = 100_000` and a delete batch of 1000.
  - Errors use fixed text plus the AWS error code only. Log the operation and code, never bodies.
  - Implement the `get_storage()` selection, with the cache marker covering backend, bucket and the Supabase vars.
- [ ] **Step 5: Run** `python3 -m pytest backend/tests/test_storage_s3.py backend/tests/test_evidence_files.py -q`. Expected: all pass.
- [ ] **Step 6: Commit:** `feat(storage): S3 backend for evidence files, chosen by EVIDENCE_STORAGE_BACKEND`.

### Task 2: Storage copy tool

**Files:**
- Create: `backend/app/storage/copy.py`
- Test: `backend/tests/test_storage_copy.py`

**Interfaces:**
- Consumes: the `Storage` protocol and `S3Storage` (Task 1).
- Produces:
  - `copy_objects(source: Storage, target: Storage, *, prefix: str = "", max_bytes: int) -> CopyReport`, with `CopyReport(copied: list[str], already_present: list[str])`;
  - CLI `python -m backend.app.storage.copy --to-s3-bucket NAME [--prefix P]`. Its source is `SupabaseStorage.from_env()`, and it prints only counts and paths.

- [ ] **Step 1: Write the failing tests** with two `MemoryStorage` instances:
  - `test_copies_every_object_byte_for_byte`: 3 objects under two orgs copy across, and sha256s match.
  - `test_rerun_skips_identical_objects`: a second run reports all 3 as `already_present` and 0 copied.
  - `test_conflicting_object_stops_the_copy`: a target object with different bytes raises `StorageError` naming the path.
  - `test_prefix_limits_the_copy`.
- [ ] **Step 2: Run** `python3 -m pytest backend/tests/test_storage_copy.py -q`. Expected: it fails with `ModuleNotFoundError`.
- [ ] **Step 3: Implement.**
  - The content type comes from `mimetypes.guess_type(path)`, falling back to `application/octet-stream`.
  - `max_bytes` defaults to the evidence upload size limit constant in `backend/app/compliance/evidence_files.py`.
- [ ] **Step 4: Run the tests.** Expected: they pass.
- [ ] **Step 5: Commit:** `feat(storage): verified copy between storage backends`.

### Task 3: Secret-safe env overrides for the API host

**Files:**
- Create: `backend/app/ops/__init__.py`, `backend/app/ops/env_overrides.py`
- Test: `backend/tests/test_env_overrides.py`

**Interfaces:**
- Produces:
  - `parse_overrides(blob: str) -> dict[str, str]`;
  - `merge_env(text: str, overrides: Mapping[str, str]) -> tuple[str, list[str]]`, returning the new text and the changed key names;
  - CLI `python -m backend.app.ops.env_overrides --parameter NAME --base PATH --out PATH [--region af-south-1]`.

  The CLI fetches an SSM SecureString with decryption. It writes `--out` atomically with mode 0600. When `--out` already exists, it first copies it to `<out>.bak-<UTC yyyymmddHHMMSS>` (mode 0600). It prints only `updated: KEY, KEY`.

- [ ] **Step 1: Write the failing tests:**
  - `test_merge_replaces_appends_and_keeps_other_lines`: comments, blank lines and unrelated keys are untouched; an existing `DATABASE_URL=` line is replaced in place; a new key is appended; the changed keys are returned.
  - `test_merge_refuses_forbidden_and_malformed_keys`: `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `POSTURE_SEAL_PRIVATE_KEYS`, a lowercase key and a value containing a newline each raise `ValueError` (the same list `deploy-api.sh` refuses).
  - `test_cli_writes_backup_and_never_prints_values`, with a stub SSM client and a `tmp_path`: the output file has mode 0600, the backup exists, and captured stdout and stderr contain the key names but not `s3cr3t-value`.
- [ ] **Step 2: Run** `python3 -m pytest backend/tests/test_env_overrides.py -q`. Expected: it fails with `ModuleNotFoundError`.
- [ ] **Step 3: Implement** (stdlib plus boto3).
- [ ] **Step 4: Run the tests.** Expected: they pass.
- [ ] **Step 5: Commit:** `feat(ops): apply API env overrides from an SSM SecureString without printing them`.

### Task 4: RDS CA bundle in the API image

**Files:**
- Create: `backend/certs/rds-af-south-1-bundle.pem`
- Test: `backend/tests/test_rds_ca_bundle.py`

- [ ] **Step 1: Write the failing test** `test_bundle_holds_only_amazon_rds_af_south_1_cas`:
  - the file loads with `cryptography.x509.load_pem_x509_certificates` into at least 1 certificate;
  - every subject contains `Amazon RDS af-south-1`;
  - `BasicConstraints.ca` is true;
  - `not_valid_after_utc` is later than 2030-01-01.
- [ ] **Step 2: Run it.** Expected: it fails with `FileNotFoundError`.
- [ ] **Step 3: Download** `https://truststore.pki.rds.amazonaws.com/af-south-1/af-south-1-bundle.pem` and save it at the path. This is a public certificate. It is proven against the live endpoint in Task 7, Step 6.
- [ ] **Step 4: Run it.** Expected: it passes. `Dockerfile.api.dockerignore` already ships `backend/**`, so no Dockerfile change is needed.
- [ ] **Step 5: Commit:** `build(api): ship the af-south-1 RDS CA bundle for verified TLS`.

### Task 5: Database comparison and copy tooling

**Files:**
- Create:
  - `scripts/db_migration/db_snapshot.py`
  - `scripts/db_migration/prepare_target.sql`
  - `scripts/db_migration/copy_database.sh`
- Modify: `.github/workflows/ci.yml` (add the new test to the Postgres job's explicit list)
- Test: `backend/tests/test_db_snapshot_postgres.py`

**Interfaces:**
- Produces:
  - `snapshot(conn) -> dict` with these sections:
    - `row_counts` (every `public` table and `supabase_migrations.schema_migrations`)
    - `sequences` (`last_value`, `is_called`)
    - `rls` (`relrowsecurity`, `relforcerowsecurity`)
    - `policies` (cmd, roles, permissive, qual, with_check)
    - `app_grants`: `cyphward_app` privileges on tables, columns, sequences, functions and schemas, read from ACLs
    - `default_acl` (for `postgres`)
    - `extensions`: name and schema, for `citext`, `pg_trgm`, `pgcrypto` and `uuid-ossp` only
    - `functions` (signature and md5 of the source)
    - `triggers`, `indexes` and `constraints` (definitions)
    - `search_path`: the database-level setting
  - `diff(a: dict, b: dict, *, structure_only: bool = False) -> list[str]`, with lines like `row_counts public.scans: 120 != 119`;
  - CLI `db_snapshot.py --source-env VAR --target-env VAR [--structure-only]`, which reads the DSNs from the named env vars and opens both connections `READ ONLY`. It prints `IDENTICAL` and exits 0, or prints each difference and exits 1. `--structure-only` skips `row_counts` and `sequences`; it is used while production is still writing, and the cutover always runs the full compare.
  - `copy_database.sh SOURCE_VAR TARGET_VAR WORKDIR`:
    - `pg_dump -Fc --no-owner --schema=public --schema=supabase_migrations`;
    - `pg_restore --list`, filtered through the exclusion file `scripts/db_migration/restore-exclude.txt` (patterns; it starts empty, and Task 8 fills it with rulings);
    - `pg_restore --exit-on-error --single-transaction --no-owner -L filtered`;
    - `ANALYZE`, then print timings.

    It refuses to run if `WORKDIR` isn't mode 700, and it never echoes DSNs.
  - `prepare_target.sql`, a psql script run as `postgres` against the RDS default database. It uses `\getenv app_password CYPHWARD_APP_PASSWORD`, so the password never appears on a command line, and:
    - creates the `NOLOGIN` roles `anon`, `authenticated`, `service_role` and `supabase_admin`;
    - creates `cyphward_app` with LOGIN, NOSUPERUSER, NOBYPASSRLS and that password;
    - runs `CREATE DATABASE cyphward`;
    - then, connected to `cyphward`: `CREATE SCHEMA extensions`, `pgcrypto` and `uuid-ossp` in `extensions`, `citext` and `pg_trgm` in `public`, and `ALTER DATABASE cyphward SET search_path = "$user", public, extensions`.
- [ ] **Step 1: Write the failing tests** against `CYPHWARD_TEST_DATABASE_ADMIN_URL` (skip when unset), reverting every mutation in `finally`:
  - `test_snapshot_of_a_database_equals_itself`.
  - `test_structure_only_ignores_row_and_sequence_drift`: after inserting a `rate_limits` row, `diff(a, b, structure_only=True)` is empty while the full `diff` names `row_counts public.rate_limits`.
  - `test_diff_names_row_count_grant_rls_and_policy_changes`: insert a `rate_limits` row, revoke `SELECT` on one table from `cyphward_app`, disable RLS on one table, and drop one policy (recreating it from its saved `pg_get_policydef`-equivalent in `finally`). `diff` names each of the four.
- [ ] **Step 2: Run** against a scratch loopback PostgreSQL 17 in the scratchpad, bootstrapped the way `.github/workflows/ci.yml`'s `postgres-races` job does (same env names, `CYPHWARD_TEST_DATABASE_ADMIN_URL` included): `python3 -m pytest backend/tests/test_db_snapshot_postgres.py -q`. Expected: it fails with `ModuleNotFoundError`. Stop that Postgres by its PID when the task ends.
- [ ] **Step 3: Implement the three files.** The test imports `db_snapshot` by path via `importlib.util.spec_from_file_location`.
- [ ] **Step 4: Run the tests.** Expected: they pass. Then dry-run `copy_database.sh` from local `cyphward_test` into a scratch local database and run `db_snapshot.py`. Expected: `IDENTICAL`.
- [ ] **Step 5: Commit:** `feat(ops): database snapshot diff and copy scripts for the RDS move`.

### Task 6: Ship the app-side support (no behaviour change)

- [ ] **Step 1: Run the suites.** Full backend suite with no DB env, plus the CI Postgres list with the full env. Expected: green. Clear local `rate_limits` before the Postgres run.
- [ ] **Step 2: Push the branch and open the PR.** Get an independent review on the strongest model, focused on Tasks 1–5 and the Review Focus.
- [ ] **Step 3: Merge.** With APPROVE and green CI on the exact head: `gh pr merge <n> -R Yoosuph/cyphward --merge --match-head-commit <sha>`, then `gh repo sync kankarofi125/cyphward --source Yoosuph/cyphward --branch main`.
- [ ] **Step 4: Verify the deploy.** Wait for the `Deploy AWS EC2` run on that SHA. Expected:
  - `Deploy Core API (EC2) success` and no rollback;
  - `/health` reports `database: connected`;
  - an SSM `docker exec cyphward-api python -c "import boto3, backend.app.storage.s3, backend.app.ops.env_overrides; print('ok')"` prints `ok`;
  - `test -f /opt/render/project/src/backend/certs/rds-af-south-1-bundle.pem` succeeds inside the container.

### Task 7: AWS resources and the local tunnel

Production infrastructure, with the owner's go given in chat on 2026-12-11. All calls use `--region af-south-1`. Record every created ID in the ledger.

- [ ] **Step 1: Generate the passwords.**
  - Generate the master and app passwords with `python3 -c "import secrets;print(secrets.token_urlsafe(32))"` into `~/.cyphward/rds.env` (mode 600) as `RDS_MASTER_PASSWORD` and `CYPHWARD_APP_PASSWORD`.
  - Generate the bucket suffix with `secrets.token_hex(4)`.
- [ ] **Step 2: Create the network pieces.**
  - Security group `cyphward-db` in the VPC, with one ingress rule: tcp 5432 from `sg-023bd2c67cdc564c1`.
  - DB subnet group `cyphward-db-subnets` over the three subnets.
  - Parameter group `cyphward-pg17` (family `postgres17`) with `rds.force_ssl=1`.
- [ ] **Step 3: Create the database.** Run `aws rds create-db-instance` with the Global Constraints values:
  - `--master-user-password` read from the env file through a `file://` JSON input (`--cli-input-json file://…`, written mode 600 and shredded afterwards), so the password never appears on a command line;
  - backup window `01:00-01:30` UTC and maintenance window `sun:02:00-sun:02:30` UTC;
  - `--copy-tags-to-snapshot`, tags `project=cyphward`.

  Then `aws rds wait db-instance-available`. Expected: the endpoint `cyphward-db.<id>.af-south-1.rds.amazonaws.com`, with `PubliclyAccessible: false`.
- [ ] **Step 4: Create the bucket.** S3 bucket per the Global Constraints (create in `af-south-1` with a `LocationConstraint`), then:
  - `put-public-access-block` (all true);
  - `put-bucket-encryption` (AES256);
  - `put-bucket-versioning` Enabled;
  - `put-bucket-lifecycle-configuration` (NoncurrentVersionExpiration 7 days, AbortIncompleteMultipartUpload 1 day);
  - `put-bucket-policy` (Deny `s3:*` when `aws:SecureTransport` is false).

  Then add the inline policy `cyphward-api-evidence-files` on `cyphward-ec2-ssm-role` with exactly the four actions from the spec.
- [ ] **Step 5: Raise the hop limit.** `aws ec2 modify-instance-metadata-options --instance-id i-03c01051773be8ef7 --http-tokens required --http-put-response-hop-limit 2`. Expected: `HttpPutResponseHopLimit: 2`, `HttpTokens: required`.
- [ ] **Step 6: Set up the local tunnel and prove TLS.**
  - Install `session-manager-plugin` per-user: extract the official `.deb` into `~/.local/lib/session-manager-plugin` and link the binary into `~/.local/bin`.
  - Write `~/.cyphward/tools/db_tunnel.sh`. It starts `AWS-StartPortForwardingSessionToRemoteHost` via the API instance from local `127.0.0.1:15432` to the RDS endpoint `5432`.
  - Connect with `psql "host=<endpoint> hostaddr=127.0.0.1 port=15432 user=postgres dbname=postgres sslmode=verify-full sslrootcert=backend/certs/rds-af-south-1-bundle.pem"` (password from `PGPASSWORD` exported from `rds.env`). Expected: `SELECT version()` shows 17.x, and `SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()` is `t`.
- [ ] **Step 7: Probe S3 from the API container.**
  - SSM `docker exec cyphward-api python -c` builds `S3Storage(<bucket>)`, then does `put` of `probe/<uuid>.txt`, `get`, `list_objects("probe")` and `delete_prefix("probe")`. It prints `probe ok`.
  - Expected: `probe ok`. This proves the instance-role credentials reach the container.

### Task 8: Rehearsal (production keeps running on Supabase)

- [ ] **Step 1: Prepare the target.** Run `prepare_target.sql` through the tunnel as `postgres`, then `set_app_password.py --target-env RDS_ADMIN_URL` (only a locally computed SCRAM verifier reaches the server). Expected: the database `cyphward` exists, and `\dn` shows `extensions` and `public`.
- [ ] **Step 2: Copy.** `copy_database.sh SUPABASE_OWNER_URL RDS_ADMIN_URL ~/.cyphward/backups/2026-12-rds-rehearsal` (dir mode 700). `SUPABASE_OWNER_URL` is today's `DATABASE_URL` from `prod.env`. `RDS_ADMIN_URL` is the tunnel DSN for `dbname=cyphward`.
  - Expected: the restore completes with `--exit-on-error`.
  - If an entry fails (for example `COMMENT ON EXTENSION`), add its exact TOC pattern to `restore-exclude.txt`, record `Task 8: Ruling: excluded <entry> — <why harmless>`, and rerun from Step 1 after dropping `cyphward`.
- [ ] **Step 3: Compare.** `db_snapshot.py --source-env SUPABASE_OWNER_URL --target-env RDS_ADMIN_URL --structure-only`. Expected: `IDENTICAL`. Then run the full compare for information only. Row and sequence differences should be limited to tables written since the dump (`audit_log`, `rate_limits`, scan tables); record them in the ledger.
- [ ] **Step 4: Check as the app role.** As `cyphward_app` through the tunnel:
  - `SHOW search_path` gives `"$user", public` (as on Supabase: the admin role, not the database, carries `extensions`);
  - every distinct public column default (`pg_get_expr` over `pg_attrdef`, sequences excepted) evaluates in a rolled-back transaction;
  - in a transaction that is rolled back, `INSERT INTO rate_limits (bucket_key, window_start, count) VALUES ('rehearsal', now(), 1)` succeeds;
  - `extensions.uuid_generate_v4()` and `TRUNCATE rate_limits` are refused, as on Supabase.

  Expected: all as stated. (Revised after review: the app role has no USAGE on `extensions` on Supabase either.)
- [ ] **Step 5: Run a throwaway API container against the rehearsal copy.**
  1. Put the overrides into the SecureString `/cyphward/rehearsal/api-env`, read from a mode-600 file:
     - the RDS `DATABASE_URL` as `cyphward_app`, with `sslmode=verify-full` and the image's `sslrootcert` path;
     - `CYPHWARD_SCHEDULER_ENABLED=false` (this also stops the compliance-reminder loop: both start in `start_daily_scan_scheduler`, `backend/app/main.py:281`);
     - `CYPHWARD_EXECUTION_RECOVERY_ENABLED=false`;
     - `SCANNER_CLAIMS_ENABLED=false`.
  2. Grant `cyphward-ec2-ssm-role` the temporary inline `cyphward-env-handoff` (`ssm:GetParameter` on `/cyphward/*/api-env`, plus `kms:Decrypt` with `kms:ViaService=ssm.af-south-1.amazonaws.com`).
  3. On the host, via SSM, run the env tool: `docker run --rm --user 0 -v /etc/cyphward-api:/cfg <current image> python -m backend.app.ops.env_overrides --parameter /cyphward/rehearsal/api-env --base /cfg/env --out /cfg/env.rehearsal`.
  4. Start the container: `docker run -d --name cyphward-api-rehearsal -p 127.0.0.1:8001:8000 --env-file /etc/cyphward-api/env.rehearsal <image>`.
  5. Expected: `curl 127.0.0.1:8001/health` returns `healthy` and `database: connected`.
  6. Clean up: stop and remove the container, shred `env.rehearsal`, and delete the parameter.
- [ ] **Step 6: Copy the files.** SSM `docker exec cyphward-api python -m backend.app.storage.copy --to-s3-bucket <bucket>`. Expected: `copied 2, already present 0`. A second run gives `copied 0, already present 2`.
- [ ] **Step 7: Record and reset.**
  - Record the timings from Step 2 in the ledger.
  - Run `DROP DATABASE cyphward`, so the cutover starts clean.
  - gpg-encrypt the dump per the release recipe, then shred the plaintext.

### Task 9: Privacy page and customer notice

Waits for the owner's answers: lead time, channel and window time.

**Files:**
- Modify: `frontend/src/pages/Privacy.tsx` (section 06 list and the policy date)
- Test: `frontend/scripts/check-public-copy.mjs`

- [ ] **Step 1: Write the failing check.** Add a requirement for `/privacy`: the visible text contains `Amazon Web Services` and `Cape Town`, and does not contain `Supabase`. Add `/privacy` to the guard's routes if it is prerendered; otherwise check `Privacy.tsx`. Run `npm run build && npm run test:public-copy`. Expected: FAIL for `/privacy`.
- [ ] **Step 2: Update section 06.** The first item becomes: `Amazon Web Services (AWS) — hosts our servers, database and file storage in Cape Town, South Africa (your account, scan data and uploaded files)`. Remove the Supabase line, update the date, then run the check. Expected: PASS.
- [ ] **Step 3: Send the notice.** Draft it for the owner: what changes, when, the window, and that no action is needed. Send it by the channel the owner chose, at the lead time they chose. The PR merges on cutover day, after the window.

### Task 10: Cutover (in the agreed window)

- [ ] **Step 1: Before the window (T−60 min).**
  - Announce the merge freeze.
  - Run Task 8, Steps 1–4 again against a fresh `cyphward` database. Expected: `IDENTICAL` with `--structure-only`.
  - Then drop it again. This catches schema drift since the rehearsal.
- [ ] **Step 2: Drain scans (T−15 min).**
  - Set `SCANNER_CLAIMS_ENABLED=false` in `/etc/cyphward-api/env` via SSM `sed` (not a secret) and restart the API.
  - Poll the read-only `SELECT count(*) FROM scans WHERE status = 'running'` on Supabase. Expected: 0.
- [ ] **Step 3: Stop the API.** SSM `systemctl stop cyphward-api.service`. Expected: `/health` fails.
- [ ] **Step 4: Fence Supabase.** Use `NOLOGIN` rather than a password change: same effect, and rollback doesn't need the old password. The owner role was checked on 2026-12-11 to have `ADMIN` on `cyphward_app` and membership of `pg_signal_backend`. As the owner role:
  - `ALTER ROLE cyphward_app NOLOGIN`;
  - `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'cyphward_app'`.

  Expected: then `SELECT count(*) FROM pg_stat_activity WHERE usename='cyphward_app'` is 0.
- [ ] **Step 5: Copy and compare.**
  - `prepare_target.sql`, then `copy_database.sh` (workdir `~/.cyphward/backups/2026-12-rds-cutover`), then `db_snapshot.py`. Expected: `IDENTICAL`.
  - Run the `cyphward_app` checks from Task 8, Step 4.
- [ ] **Step 6: Switch the settings.**
  - Put the SecureString `/cyphward/cutover/api-env` with:
    - `DATABASE_URL` (RDS, `cyphward_app`, `verify-full`, `sslrootcert`);
    - `EVIDENCE_STORAGE_BACKEND=s3`;
    - `EVIDENCE_S3_BUCKET=<bucket>`;
    - `AWS_REGION=af-south-1`;
    - `SCANNER_CLAIMS_ENABLED=true`.
  - Run the env tool with `--base /cfg/env --out /cfg/env`, which backs it up as `env.bak-<ts>`.
  - Run the storage copy once more in a one-off container (`docker run --rm --env-file /etc/cyphward-api/env <image> python -m backend.app.storage.copy --to-s3-bucket <bucket>`; the Supabase settings are still present). Expected: `copied 0, already present 2`, or more if files were uploaded since the rehearsal.
  - Start the API.
- [ ] **Step 7: Verify.**
  - The deploy-style health check: `database: connected`.
  - Public `/health` 20-run timing against the 0.37 s median.
  - The owner signs in, opens the dashboard and compliance, and downloads one evidence file.
  - The API logs for 10 minutes show no 5xx.
- [ ] **Step 8: Clean up and record.**
  - Delete the parameter and remove the inline `cyphward-env-handoff`.
  - Point `~/.cyphward/prod.env` `DATABASE_URL` at the RDS admin tunnel DSN, keeping the Supabase owner URL as `SUPABASE_OWNER_URL` for the fallback week.
  - Lift the freeze.
- [ ] **Rollback (only before Step 7 passes):**
  1. Copy the `env.bak-<ts>` back over `env` via SSM.
  2. `ALTER ROLE cyphward_app LOGIN` on Supabase.
  3. Start the API and verify health.

  After customer writes land on RDS: fix forward only.

### Task 11: Afterwards

- [ ] **Step 1: Alarms.** Create the SNS topic `cyphward-db-alarms` with the owner's email; the owner confirms the subscription. Add CloudWatch alarms on `cyphward-db`:
  - `FreeStorageSpace < 5 GiB`;
  - `CPUCreditBalance < 20`;
  - `DatabaseConnections > 80`.

  The spec's "no automated backup in 26 hours" becomes an RDS event subscription (`aws rds create-event-subscription`, source type `db-instance`, category `backup`) to the same topic. RDS has no backup-age metric, so a failed or skipped backup event is the closest signal. Record this as a ruling.
- [ ] **Step 2: Docs PR.** Update the README architecture table (API on EC2, database on RDS, files on S3), remove `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` from the host env with an SSM `cp env env.bak-<ts> && sed -i -E '/^(SUPABASE_URL|SUPABASE_SERVICE_ROLE_KEY)=/d' /etc/cyphward-api/env`, then a restart and health check (key names aren't secret; values are never printed), and refresh the memory notes (release procedure: the tunnel replaces the pooler).
- [ ] **Step 3: Fallback week (day 7).**
  - Take the final gpg-encrypted Supabase backup.
  - Remind the owner to cancel the Supabase project.
  - Drop `SUPABASE_OWNER_URL` from `prod.env`.
  - Shred the `/etc/cyphward-api/env.bak-*` files on the host (they hold the old Supabase password and service key).
