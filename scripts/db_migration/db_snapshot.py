#!/usr/bin/env python3
"""Compare two Cyphward databases section by section: the proof that an RDS copy matches the Supabase source.

    db_snapshot.py --source-env SUPABASE_OWNER_URL --target-env RDS_ADMIN_URL [--structure-only]

The DSNs are read from the named environment variables (never from the command line) and both connections are
read-only, in one repeatable-read snapshot each. Prints IDENTICAL and exits 0, or prints one line per difference
and exits 1. --structure-only skips row counts and sequence positions, for comparing while the source still
takes writes; the cutover always runs the full comparison.

Covered: row counts, sequences, row-level security flags, policies, cyphward_app's granted privileges (tables,
columns, sequences, functions, schemas) and its effective privileges however they arrive (role membership,
predefined roles), its attributes (login excepted: the cutover fences Supabase with NOLOGIN) and memberships,
postgres's default privileges in the copied schemas, the four required extensions and their schemas, functions,
triggers, indexes, constraints, columns, and the database/role settings for postgres and cyphward_app (values
other than search_path compared by hash, never printed; Supabase's own app.settings.* are ignored).
"""
import argparse
import hashlib
import os
import sys
from typing import Any, Dict, List

import psycopg
from psycopg import sql

SCHEMAS = ("public", "supabase_migrations")
APP_ROLE = "cyphward_app"
EXTENSIONS = ("citext", "pg_trgm", "pgcrypto", "uuid-ossp")
ADMIN_ROLE = "postgres"
TABLE_PRIVILEGES = ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN")
DATA_SECTIONS = ("row_counts", "sequences")

Snapshot = Dict[str, Dict[str, Any]]

# Objects that belong to an extension (pg_trgm and citext live in public) are the extension's, not ours.
_NOT_EXTENSION = "NOT EXISTS (SELECT 1 FROM pg_depend e WHERE e.classid = {cat}::regclass AND e.objid = {oid} AND e.deptype = 'e')"


def normalize(text: str) -> str:
    """An expression or definition with parentheses dropped and spacing collapsed outside quoted text.

    A restore re-parses expressions, so ((a AND b) AND c) comes back as (a AND b AND c): same meaning, different
    text. A restore never changes meaning (and stops at the first error), so this comparison only has to catch
    objects that are missing or different, not regrouped."""
    out: List[str] = []
    quote = ""
    i = 0
    while i < len(text):
        ch = text[i]
        if quote:
            out.append(ch)
            if ch == quote:
                if i + 1 < len(text) and text[i + 1] == quote:  # doubled quote: still inside
                    out.append(text[i + 1])
                    i += 1
                else:
                    quote = ""
        elif ch in "'\"":
            quote = ch
            out.append(ch)
        elif ch in "()":
            pass
        elif ch.isspace():
            if out and out[-1] != " ":
                out.append(" ")
        else:
            out.append(ch)
        i += 1
    return "".join(out).strip()


def _rows(conn: psycopg.Connection, query: str, params: Any = None) -> List[tuple]:
    return conn.execute(query, params).fetchall()


def _privileges(conn: psycopg.Connection, query: str) -> Dict[str, str]:
    out: Dict[str, List[str]] = {}
    for key, privilege in _rows(conn, query, {"role": APP_ROLE, "schemas": list(SCHEMAS)}):
        out.setdefault(key, []).append(privilege)
    return {k: ",".join(sorted(v)) for k, v in out.items()}


def snapshot(conn: psycopg.Connection) -> Snapshot:
    schemas = list(SCHEMAS)
    snap: Snapshot = {}

    tables = _rows(conn, """
        SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY(%s) AND c.relkind IN ('r', 'p') ORDER BY 1, 2""", (schemas,))
    snap["row_counts"] = {
        f"{s}.{t}": conn.execute(sql.SQL("SELECT count(*) FROM {}.{}").format(sql.Identifier(s), sql.Identifier(t)))
        .fetchone()[0] for s, t in tables}

    sequences = _rows(conn, """
        SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY(%s) AND c.relkind = 'S' ORDER BY 1, 2""", (schemas,))
    snap["sequences"] = {}
    for s, name in sequences:
        last, called = conn.execute(sql.SQL("SELECT last_value, is_called FROM {}.{}").format(
            sql.Identifier(s), sql.Identifier(name))).fetchone()
        snap["sequences"][f"{s}.{name}"] = f"last_value={last} is_called={called}"

    snap["rls"] = {f"{s}.{t}": f"enabled={on} forced={forced}" for s, t, on, forced in _rows(conn, """
        SELECT n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY(%s) AND c.relkind IN ('r', 'p')""", (schemas,))}

    snap["policies"] = {f"{s}.{t}.{p}": normalize(f"{permissive} {cmd} to {roles} using: {qual} check: {check}")
                        for s, t, p, permissive, cmd, roles, qual, check in _rows(conn, """
        SELECT schemaname, tablename, policyname, permissive, cmd,
               array_to_string(ARRAY(SELECT unnest(roles) ORDER BY 1), ','), qual, with_check
        FROM pg_policies WHERE schemaname = ANY(%s)""", (schemas,))}

    grants: Dict[str, str] = {}
    grants.update(_privileges(conn, """
        SELECT 'table ' || n.nspname || '.' || c.relname, a.privilege_type
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault((CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END)::"char",
                                                                      c.relowner))) a
        WHERE n.nspname = ANY(%(schemas)s) AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
          AND a.grantee IN (0, (SELECT oid FROM pg_roles WHERE rolname = %(role)s))"""))
    grants.update(_privileges(conn, """
        SELECT 'column ' || n.nspname || '.' || c.relname || '.' || att.attname, a.privilege_type
        FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL aclexplode(att.attacl) a
        WHERE n.nspname = ANY(%(schemas)s) AND att.attnum > 0 AND att.attacl IS NOT NULL
          AND a.grantee IN (0, (SELECT oid FROM pg_roles WHERE rolname = %(role)s))"""))
    grants.update(_privileges(conn, """
        SELECT 'function ' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
               a.privilege_type
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        WHERE n.nspname = ANY(%(schemas)s) AND """ + _NOT_EXTENSION.format(cat="'pg_proc'", oid="p.oid") + """
          AND a.grantee IN (0, (SELECT oid FROM pg_roles WHERE rolname = %(role)s))"""))
    grants.update(_privileges(conn, """
        SELECT 'schema ' || n.nspname, a.privilege_type
        FROM pg_namespace n CROSS JOIN LATERAL aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
        WHERE (n.nspname = ANY(%(schemas)s) OR n.nspname = 'extensions')
          AND a.grantee IN (0, (SELECT oid FROM pg_roles WHERE rolname = %(role)s))"""))
    snap["app_grants"] = grants

    acl: Dict[str, List[str]] = {}
    for key, privilege in _rows(conn, """
        SELECT coalesce(n.nspname, '*') || ' ' || d.defaclobjtype::text || ' to '
               || CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END, a.privilege_type
        FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
        CROSS JOIN LATERAL aclexplode(d.defaclacl) a
        WHERE pg_get_userbyid(d.defaclrole) = 'postgres' AND (d.defaclnamespace = 0 OR n.nspname = ANY(%s))""",
        (schemas,)):
        acl.setdefault(key, []).append(privilege)
    snap["default_acl"] = {k: ",".join(sorted(v)) for k, v in acl.items()}

    snap["extensions"] = dict(_rows(conn, """
        SELECT e.extname, n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
        WHERE e.extname = ANY(%s)""", (list(EXTENSIONS),)))

    snap["functions"] = {f"{s}.{name}({args})": detail for s, name, args, detail in _rows(conn, """
        SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid),
               'returns ' || pg_get_function_result(p.oid) || ' lang ' || l.lanname || ' kind ' || p.prokind::text
               || ' volatile ' || p.provolatile::text || ' secdef ' || p.prosecdef
               || ' config ' || coalesce(array_to_string(p.proconfig, ';'), '-') || ' src ' || md5(p.prosrc)
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
        WHERE n.nspname = ANY(%s) AND """ + _NOT_EXTENSION.format(cat="'pg_proc'", oid="p.oid"), (schemas,))}

    snap["triggers"] = {f"{s}.{t}.{name}": normalize(definition) for s, t, name, definition in _rows(conn, """
        SELECT n.nspname, c.relname, tg.tgname, pg_get_triggerdef(tg.oid) || ' enabled=' || tg.tgenabled::text
        FROM pg_trigger tg JOIN pg_class c ON c.oid = tg.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY(%s) AND NOT tg.tgisinternal""", (schemas,))}

    snap["indexes"] = {f"{s}.{name}": normalize(definition) for s, name, definition in _rows(conn, """
        SELECT schemaname, indexname, indexdef FROM pg_indexes WHERE schemaname = ANY(%s)""", (schemas,))}

    snap["constraints"] = {f"{s}.{t}.{name}": normalize(definition) for s, t, name, definition in _rows(conn, """
        SELECT n.nspname, coalesce(c.relname, '-'), con.conname,
               con.contype::text || ' ' || pg_get_constraintdef(con.oid) || ' deferrable=' || con.condeferrable
        FROM pg_constraint con JOIN pg_namespace n ON n.oid = con.connamespace
        LEFT JOIN pg_class c ON c.oid = con.conrelid
        WHERE n.nspname = ANY(%s)""", (schemas,))}

    snap["columns"] = {f"{s}.{t}.{col}": normalize(detail) for s, t, col, detail in _rows(conn, """
        SELECT n.nspname, c.relname, a.attname,
               format_type(a.atttypid, a.atttypmod) || ' notnull=' || a.attnotnull
               || ' default=' || coalesce(pg_get_expr(d.adbin, d.adrelid), '-')
               || ' identity=' || a.attidentity::text || ' generated=' || a.attgenerated::text
               || ' collation=' || coalesce((SELECT collname FROM pg_collation WHERE oid = a.attcollation), '-')
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE n.nspname = ANY(%s) AND c.relkind IN ('r', 'p', 'v', 'm') AND a.attnum > 0 AND NOT a.attisdropped""",
        (schemas,))}

    snap["settings"] = {}
    for scope, entry in _rows(conn, """
        SELECT CASE WHEN s.setrole = 0 THEN 'database'
                    WHEN s.setdatabase = 0 THEN 'role ' || pg_get_userbyid(s.setrole)
                    ELSE 'role ' || pg_get_userbyid(s.setrole) || ' in database' END, x
        FROM pg_db_role_setting s CROSS JOIN LATERAL unnest(s.setconfig) x
        WHERE (s.setrole = 0 AND s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database()))
           OR (pg_get_userbyid(s.setrole) IN (%s, %s)
               AND s.setdatabase IN (0, (SELECT oid FROM pg_database WHERE datname = current_database())))""",
                              (ADMIN_ROLE, APP_ROLE)):
        name, _, value = entry.partition("=")
        if name.startswith("app.settings."):  # Supabase's API gateway settings; nothing here reads them
            continue
        shown = value if name == "search_path" else "md5:" + hashlib.md5(value.encode()).hexdigest()
        snap["settings"][f"{scope} {name}"] = shown

    attributes = conn.execute("""
        SELECT format('super=%%s inherit=%%s createrole=%%s createdb=%%s replication=%%s bypassrls=%%s connlimit=%%s '
                      'valid_until=%%s', rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolreplication,
                      rolbypassrls, rolconnlimit, coalesce(rolvaliduntil::text, '-'))
        FROM pg_roles WHERE rolname = %s""", (APP_ROLE,)).fetchone()
    snap["app_role"] = {
        "attributes": attributes[0] if attributes else "(no such role)",
        "member_of": conn.execute("""
            SELECT coalesce(string_agg(rolname, ',' ORDER BY rolname), '-') FROM pg_roles
            WHERE rolname <> %s AND pg_has_role(%s, oid, 'MEMBER')""", (APP_ROLE, APP_ROLE)).fetchone()[0],
        "owns": conn.execute("""
            SELECT coalesce(string_agg(n.nspname || '.' || c.relname, ',' ORDER BY 1), '-')
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = ANY(%s) AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = %s)""",
                             (schemas, APP_ROLE)).fetchone()[0],
    } if attributes else {"attributes": "(no such role)"}

    effective: Dict[str, str] = {}
    if attributes:
        params = {"role": APP_ROLE, "schemas": schemas, "table_privs": list(TABLE_PRIVILEGES)}
        for key, privileges in _rows(conn, """
            SELECT 'table ' || n.nspname || '.' || c.relname, string_agg(p, ',' ORDER BY p)
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN unnest(%(table_privs)s::text[]) p
            WHERE n.nspname = ANY(%(schemas)s) AND c.relkind IN ('r', 'p', 'v', 'm')
              AND has_table_privilege(%(role)s, c.oid, p)
            GROUP BY 1
            UNION ALL
            SELECT 'sequence ' || n.nspname || '.' || c.relname, string_agg(p, ',' ORDER BY p)
            FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            CROSS JOIN unnest(ARRAY['USAGE', 'SELECT', 'UPDATE']) p
            WHERE n.nspname = ANY(%(schemas)s) AND c.relkind = 'S' AND has_sequence_privilege(%(role)s, c.oid, p)
            GROUP BY 1
            UNION ALL
            SELECT 'function ' || n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
                   'EXECUTE'
            FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = ANY(%(schemas)s) AND has_function_privilege(%(role)s, p.oid, 'EXECUTE')
              AND """ + _NOT_EXTENSION.format(cat="'pg_proc'", oid="p.oid") + """
            UNION ALL
            SELECT 'schema ' || n.nspname, string_agg(p, ',' ORDER BY p)
            FROM pg_namespace n CROSS JOIN unnest(ARRAY['USAGE', 'CREATE']) p
            WHERE (n.nspname = ANY(%(schemas)s) OR n.nspname = 'extensions') AND has_schema_privilege(%(role)s, n.oid, p)
            GROUP BY 1
            UNION ALL
            SELECT 'database', string_agg(p, ',' ORDER BY p)
            FROM unnest(ARRAY['CONNECT', 'TEMP', 'CREATE']) p
            WHERE has_database_privilege(%(role)s, current_database(), p)""", params):
            effective[key] = privileges or "-"
    snap["app_effective"] = effective
    return snap


def diff(a: Snapshot, b: Snapshot, *, structure_only: bool = False) -> List[str]:
    lines: List[str] = []
    for section in sorted(set(a) | set(b)):
        if structure_only and section in DATA_SECTIONS:
            continue
        left, right = a.get(section, {}), b.get(section, {})
        for key in sorted(set(left) | set(right)):
            if left.get(key) != right.get(key):
                lines.append(f"{section} {key}: {left.get(key, '(missing)')} != {right.get(key, '(missing)')}")
    return lines


def _read(env_name: str) -> Snapshot:
    dsn = os.environ.get(env_name, "")
    if not dsn:
        raise SystemExit(f"{env_name} is not set")
    try:
        with psycopg.connect(dsn, connect_timeout=15) as conn:
            conn.isolation_level = psycopg.IsolationLevel.REPEATABLE_READ
            conn.read_only = True
            with conn.transaction():
                return snapshot(conn)
    except psycopg.Error as exc:  # never print the DSN or the server's message (it can echo connection details)
        raise SystemExit(f"could not read {env_name} ({type(exc).__name__})") from None


def main(argv: List[str] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--source-env", required=True)
    parser.add_argument("--target-env", required=True)
    parser.add_argument("--structure-only", action="store_true")
    args = parser.parse_args(argv)
    lines = diff(_read(args.source_env), _read(args.target_env), structure_only=args.structure_only)
    if not lines:
        print("IDENTICAL")
        return 0
    print("\n".join(lines))
    return 1


if __name__ == "__main__":
    sys.exit(main())
