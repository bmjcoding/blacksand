# sharp 0.35.5, two files

`operation.cjs.gz` and `operation.mjs.gz` are `dist/operation.cjs` and `dist/operation.mjs` from the npm
tarball of `sharp@0.35.5`, gzipped, byte for byte. That tarball matched the integrity npm states for it
(`sha512-Ywn4OnzGukp7CDMrp08RQ50YKmuwG47brZgIVPTvBaaAfQlRlygrRqSrxdCiL9M+LlzLBiJ68IR1QqvzHyjC7g==`), and
each file's SHA-256 is the one `lib/native-scan-contexts.json` records for it, which
`test/native-scan-contexts.test.mjs` checks before using them. sharp is Apache-2.0 (`LICENSE`, from the
same tarball).
