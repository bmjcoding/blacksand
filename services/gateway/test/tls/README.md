# Test TLS fixtures

A self-signed test CA (`ca.pem`, its key discarded after signing) and one server certificate and key (`server.pem`, `server.key`)
for loopback stand-ins of the gateway and of vendor hosts in the gateway's tests. Nothing trusts this CA outside a test that
passes it explicitly. The names are the vendor hosts the policy fixtures pin, so a test can resolve them to `127.0.0.1` through an
injected resolver and verify the stand-in's certificate exactly as the gateway verifies a vendor's. Never use these files outside
tests.
