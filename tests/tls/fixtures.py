"""Fresh test identities. Call only in a TemporaryDirectory, never in evidence."""
from pathlib import Path
import shutil
import subprocess
import tempfile


def make_credentials(directory: Path) -> None:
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
        for role, serial, subject, san in (
            ("server", "2", "localhost", "DNS:localhost,IP:127.0.0.1"),
            ("client", "3", "node-mbt-client", None),
            ("alternate", "4", "worker.service.test", "DNS:worker.service.test"),
        ):
            usage = "serverAuth" if san else "clientAuth"
            ext = root / (role + ".ext")
            ext.write_text("basicConstraints=critical,CA:FALSE\n"
                           "keyUsage=critical,digitalSignature\n"
                           f"extendedKeyUsage={usage}\n"
                           + (f"subjectAltName={san}\n" if san else ""))
            csr = str(root / (role + ".csr"))
            openssl("req", "-new", *pair, "-keyout", role + ".key", "-out", csr,
                    "-subj", "/CN=" + subject)
            openssl("x509", "-req", "-in", csr, "-CA", "ca.pem", "-CAkey", str(root / "ca.key"),
                    "-set_serial", serial, "-days", "1", "-sha256", "-extfile", str(ext),
                    "-out", role + ".pem")
