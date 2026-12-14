# Test TLS fixtures

A self-signed ECDSA P-256 test CA (`ca.pem`, its key discarded after signing) and one P-256 server certificate and key
(`server.pem`, `server.key`) for loopback stand-ins of the gateway and of vendor hosts in the gateway's tests. Nothing trusts
this CA outside a test that passes it explicitly. The names are the vendor hosts the policy fixtures pin, so a test can resolve
them to `127.0.0.1` through an injected resolver and verify the stand-in's certificate exactly as the gateway verifies a
vendor's. Never use these files outside tests.

P-256, not Ed25519: Apple's `/usr/bin/git` (LibreSSL) can't verify Ed25519 certificates, and `test-fixtures.test.ts` checks both
the key type and a real `/usr/bin/git ls-remote`. To replace them, make a new P-256 CA key in a temporary directory, sign a new
P-256 leaf with the same subject alternative names (`openssl x509 -in server.pem -noout -ext subjectAltName`) and `serverAuth`,
both valid for ten years, then delete the CA key.
