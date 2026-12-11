"""Applying secret API settings from an SSM SecureString to the host's env file, without ever printing a value."""
import os
import stat

import pytest

BASE = """# Cyphward API
CYPHWARD_ENV=production

DATABASE_URL=postgresql://old-user:old-pass@old-host:6543/postgres
SUPABASE_URL=https://proj.supabase.co
# trailing comment
"""


def test_parse_overrides_reads_env_lines():
    from backend.app.ops.env_overrides import parse_overrides

    blob = "# note\n\nDATABASE_URL=postgresql://u:p@h/db?a=b\nEVIDENCE_STORAGE_BACKEND=s3\n"
    assert parse_overrides(blob) == {"DATABASE_URL": "postgresql://u:p@h/db?a=b", "EVIDENCE_STORAGE_BACKEND": "s3"}
    with pytest.raises(ValueError):
        parse_overrides("NOT A LINE\n")
    with pytest.raises(ValueError):
        parse_overrides("A=1\nA=2\n")


def test_merge_replaces_appends_and_keeps_other_lines():
    from backend.app.ops.env_overrides import merge_env

    text, changed = merge_env(BASE, {"DATABASE_URL": "postgresql://new", "EVIDENCE_S3_BUCKET": "b",
                                     "CYPHWARD_ENV": "production"})
    assert text == BASE.replace("DATABASE_URL=postgresql://old-user:old-pass@old-host:6543/postgres",
                                "DATABASE_URL=postgresql://new") + "EVIDENCE_S3_BUCKET=b\n"
    assert changed == ["DATABASE_URL", "EVIDENCE_S3_BUCKET"]  # CYPHWARD_ENV kept its value


def test_merge_drops_later_duplicates_of_a_replaced_key():
    from backend.app.ops.env_overrides import merge_env

    text, _ = merge_env("A=1\nB=2\nA=3\n", {"A": "9"})
    assert text == "A=9\nB=2\n"


@pytest.mark.parametrize("key, value", [
    ("AWS_ACCESS_KEY_ID", "x"), ("AWS_SECRET_ACCESS_KEY", "x"), ("AWS_SESSION_TOKEN", "x"),
    ("POSTURE_SEAL_PRIVATE_KEYS", "x"), ("database_url", "x"), ("1BAD", "x"), ("GOOD", "line\nbreak"),
    ("GOOD", "carriage\rreturn"),
])
def test_merge_refuses_forbidden_and_malformed_keys(key, value):
    from backend.app.ops.env_overrides import merge_env

    with pytest.raises(ValueError) as raised:
        merge_env(BASE, {key: value})
    assert value not in str(raised.value) or value == "x"


class _StubSSM:
    def __init__(self, value):
        self.value, self.calls = value, []

    def get_parameter(self, **kwargs):
        self.calls.append(kwargs)
        return {"Parameter": {"Value": self.value}}


def test_cli_writes_backup_and_never_prints_values(tmp_path, capsys):
    from backend.app.ops.env_overrides import main

    env = tmp_path / "env"
    env.write_text(BASE)
    os.chmod(env, 0o600)
    ssm = _StubSSM("DATABASE_URL=postgresql://app:s3cr3t-value@db/cyphward\nEVIDENCE_STORAGE_BACKEND=s3\n")
    assert main(["--parameter", "/cyphward/cutover/api-env", "--base", str(env), "--out", str(env)], ssm=ssm) == 0

    assert ssm.calls == [{"Name": "/cyphward/cutover/api-env", "WithDecryption": True}]
    assert "DATABASE_URL=postgresql://app:s3cr3t-value@db/cyphward\n" in env.read_text()
    assert stat.S_IMODE(env.stat().st_mode) == 0o600
    backups = list(tmp_path.glob("env.bak-*"))
    assert len(backups) == 1 and backups[0].read_text() == BASE
    assert stat.S_IMODE(backups[0].stat().st_mode) == 0o600
    out = capsys.readouterr()
    assert out.out.strip() == "updated: DATABASE_URL, EVIDENCE_STORAGE_BACKEND"
    assert "s3cr3t-value" not in out.out + out.err
    assert [p.name for p in tmp_path.iterdir() if p.name.startswith(".")] == []  # no temp file left behind


def test_cli_new_output_file_has_no_backup(tmp_path, capsys):
    from backend.app.ops.env_overrides import main

    base, out = tmp_path / "env", tmp_path / "env.rehearsal"
    base.write_text(BASE)
    assert main(["--parameter", "p", "--base", str(base), "--out", str(out)], ssm=_StubSSM("A_KEY=1\n")) == 0
    assert out.read_text() == BASE + "A_KEY=1\n" and base.read_text() == BASE
    assert stat.S_IMODE(out.stat().st_mode) == 0o600
    assert list(tmp_path.glob("*.bak-*")) == []


def test_cli_refuses_a_bad_parameter_without_echoing_it(tmp_path, capsys):
    from backend.app.ops.env_overrides import main

    env = tmp_path / "env"
    env.write_text(BASE)
    assert main(["--parameter", "p", "--base", str(env), "--out", str(env)],
                ssm=_StubSSM("AWS_SECRET_ACCESS_KEY=s3cr3t-value\n")) == 1
    out = capsys.readouterr()
    assert "s3cr3t-value" not in out.out + out.err
    assert env.read_text() == BASE and list(tmp_path.glob("env.bak-*")) == []


SENTINEL = "s3cr3t-SENTINEL"


@pytest.mark.parametrize("blob", [
    f"postgresql://cyphward_app:{SENTINEL}@db.example/cyphward?sslmode=verify-full\n",  # no KEY= at all
    f"DATABASE_URL postgresql://cyphward_app:{SENTINEL}@db.example/cyphward\n",  # space instead of =
    f"DATABASE_URL=postgresql://u:pw\x0b{SENTINEL}@h/db?sslmode=require\n",  # vertical tab: splitlines() would split here
    f"DATABASE_URL=postgresql://u:pw {SENTINEL}@h/db?sslmode=require\n",  # Unicode line separator
    f"DATABASE_URL=postgresql://u:pw\x85{SENTINEL}@h/db?sslmode=require\n",  # NEL
    f"DATABASE_URL=postgresql://u:pw\x1e{SENTINEL}@h/db?sslmode=require\n",  # record separator
    f"DATABASE_URL=postgresql://u:pw\x00{SENTINEL}@h/db?sslmode=require\n",
    f"DATABASE_URL=postgresql://u:pw\r{SENTINEL}@h/db?sslmode=require\n",
])
def test_cli_refusals_never_echo_secret_text_and_write_nothing(tmp_path, capsys, blob):
    from backend.app.ops.env_overrides import main

    env = tmp_path / "env"
    env.write_text(BASE)
    assert main(["--parameter", "p", "--base", str(env), "--out", str(env)], ssm=_StubSSM(blob)) == 1
    out = capsys.readouterr()
    assert SENTINEL not in out.out + out.err
    assert env.read_text() == BASE and sorted(p.name for p in tmp_path.iterdir()) == ["env"]


def test_merge_refusal_never_echoes_a_malformed_key():
    from backend.app.ops.env_overrides import merge_env

    with pytest.raises(ValueError) as raised:
        merge_env(BASE, {f"postgresql://u:{SENTINEL}@h/db?x": "1"})
    assert SENTINEL not in str(raised.value)


def test_tabs_inside_values_are_kept():
    from backend.app.ops.env_overrides import parse_overrides

    assert parse_overrides("NOTE=a\tb\n") == {"NOTE": "a\tb"}


def test_merge_reads_the_base_file_as_docker_does():
    # docker splits env files on newline only: "A=1<VT>B=2" is one setting A, so B is new and gets appended.
    from backend.app.ops.env_overrides import merge_env

    text, changed = merge_env("A=1\x0bB=2\nC=3\n", {"B": "9"})
    assert text == "A=1\x0bB=2\nC=3\nB=9\n" and changed == ["B"]
