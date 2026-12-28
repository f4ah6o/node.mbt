"""Fresh test identities. Call only in a TemporaryDirectory, never in evidence."""
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile


def make_credentials(directory: Path, *, names=False, intermediate=False, expired=False, revocation=False,
                     pfx=False) -> None:
    directory = Path(directory).resolve()
    executable = shutil.which("openssl")
    if not executable:
        raise RuntimeError("OpenSSL 3.x is required to generate ephemeral test identities")

    def openssl(*args):
        # Keep generated key material and tool diagnostics out of test evidence.
        result = subprocess.run([executable, *args], cwd=directory, env={"LANG": "C"},
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=15, umask=0o077)
        if result.returncode:
            raise RuntimeError("OpenSSL test identity creation failed: " + args[0])

    with tempfile.TemporaryDirectory(dir=directory) as staging:
        root = Path(staging)
        pair = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-noenc"]
        for ca in ("ca", "other-ca"):
            openssl("req", "-new", "-x509", *pair, "-days", "1", "-sha256", "-subj",
                    "/CN=node-mbt-test-" + ca, "-keyout", str(root / (ca + ".key")),
                    "-out", ca + ".pem", "-addext", "basicConstraints=critical,CA:TRUE",
                    "-addext", "keyUsage=critical,keyCertSign,cRLSign")
        if intermediate:
            csr = str(root / "intermediate.csr")
            ext = root / "intermediate.ext"
            ext.write_text("basicConstraints=critical,CA:TRUE,pathlen:0\n"
                           "keyUsage=critical,keyCertSign,cRLSign\n")
            openssl("req", "-new", *pair, "-keyout", str(root / "intermediate.key"),
                    "-out", csr, "-subj", "/CN=node-mbt-test-intermediate")
            openssl("x509", "-req", "-in", csr, "-CA", "ca.pem", "-CAkey", str(root / "ca.key"),
                    "-set_serial", "6", "-days", "1", "-sha256", "-extfile", str(ext),
                    "-out", "intermediate.pem")
        leaves = [
            ("server", "2", "localhost", "DNS:localhost,IP:127.0.0.1"),
            ("client", "3", "node-mbt-client", None),
            ("alternate", "4", "worker.service.test", "DNS:worker.service.test"),
        ]
        if names:
            leaves.append(("names", "5", "outside.test",
                           "DNS:*.service.test,DNS:exact.test,IP:127.0.0.1,IP:::1"))
        for role, serial, subject, san in leaves:
            usage = "serverAuth" if san else "clientAuth"
            ext = root / (role + ".ext")
            ext.write_text("basicConstraints=critical,CA:FALSE\n"
                           "keyUsage=critical,digitalSignature\n"
                           f"extendedKeyUsage={usage}\n"
                           + (f"subjectAltName={san}\n" if san else ""))
            csr = str(root / (role + ".csr"))
            openssl("req", "-new", *pair, "-keyout", role + ".key", "-out", csr,
                    "-subj", "/CN=" + subject)
            issuer = "intermediate" if intermediate and role == "server" else "ca"
            # OpenSSL 3.5 rejects a negative lifetime. At zero days notAfter
            # is the issuance time, so verification sees the leaf as expired.
            days = "0" if expired and role == "server" else "1"
            openssl("x509", "-req", "-in", csr, "-CA", issuer + ".pem",
                    "-CAkey", str(root / (issuer + ".key")),
                    "-set_serial", serial, "-days", days, "-sha256", "-extfile", str(ext),
                    "-out", role + ".pem")
        if pfx:
            # Keep the temporary passphrase out of process arguments, environment
            # variables and comparison reports. The caller owns this directory.
            fd = os.open(directory / "identity.pass", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, "wb") as stream:
                stream.write(secrets.token_urlsafe(32).encode("ascii"))
            for role in ("server", "client", "alternate"):
                extra = ["-certfile", "intermediate.pem"] if intermediate and role == "server" else []
                openssl("pkcs12", "-export", "-inkey", role + ".key", "-in", role + ".pem",
                        "-out", role + ".p12", "-passout", "file:identity.pass", *extra)
        if revocation:
            # Independent temporary databases let the two peers check
            # revocation separately, with an empty signed list as a control.
            for role in ("clean", "client", "server"):
                database = root / (role + ".db")
                database.touch()
                config = root / (role + ".cnf")
                config.write_text(
                    "[ca]\ndefault_ca=fixture\n[fixture]\n"
                    f"database={database}\nprivate_key={root / 'ca.key'}\n"
                    "certificate=ca.pem\ndefault_md=sha256\ndefault_crl_days=1\n"
                )
                args = ["ca", "-batch", "-config", str(config)]
                if role != "clean":
                    openssl(*args, "-revoke", role + ".pem")
                openssl(*args, "-gencrl", "-out", role + ".crl")
