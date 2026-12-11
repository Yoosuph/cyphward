#!/usr/bin/env python3
"""Set cyphward_app's password on the target database without the password ever reaching the server.

    CYPHWARD_APP_PASSWORD=... set_app_password.py --target-env RDS_ADMIN_URL

libpq computes the SCRAM-SHA-256 verifier on this machine (PQencryptPasswordConn) and only the verifier is sent,
so the password cannot be kept by pg_stat_statements or written to a server log. Prints nothing secret.
"""
import argparse
import os
import sys
from typing import List, Optional

import psycopg
from psycopg import sql

ROLE = "cyphward_app"


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--target-env", required=True)
    args = parser.parse_args(argv)
    dsn, password = os.environ.get(args.target_env, ""), os.environ.get("CYPHWARD_APP_PASSWORD", "")
    if not dsn or not password:
        print(f"{args.target_env} and CYPHWARD_APP_PASSWORD must both be set", file=sys.stderr)
        return 2
    try:
        with psycopg.connect(dsn, autocommit=True, connect_timeout=15) as conn:
            verifier = conn.pgconn.encrypt_password(password.encode(), ROLE.encode(), b"scram-sha-256").decode()
            conn.execute(sql.SQL("ALTER ROLE {} PASSWORD {}").format(sql.Identifier(ROLE), sql.Literal(verifier)))
    except psycopg.Error as exc:
        print(f"could not set the password ({type(exc).__name__})", file=sys.stderr)
        return 1
    print(f"{ROLE} password set (SCRAM-SHA-256 verifier computed locally)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
