"""Fresh test identities. Call only in a TemporaryDirectory, never in evidence."""
from pathlib import Path
import shutil
import subprocess
import tempfile


def make_credentials(directory: Path, *, names=False, intermediate=False, expired=False) -> None:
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
            days = "-1" if expired and role == "server" else "1"
            openssl("x509", "-req", "-in", csr, "-CA", issuer + ".pem",
                    "-CAkey", str(root / (issuer + ".key")),
                    "-set_serial", serial, "-days", days, "-sha256", "-extfile", str(ext),
                    "-out", role + ".pem")
