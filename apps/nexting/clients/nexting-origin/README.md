# Verified connections to your service

Some networks answer a DNS lookup with a wrong address or put their own
certificate in front of a server. This module tries the address of the system
first, checks the certificate chain against a list of certificate authority keys,
and only then falls back to remembered addresses and public DNS over HTTPS. No
request byte leaves before the peer is verified. It has no dependencies.

- `src/product.mjs` holds your hosts. The values here are placeholders. Set
  `ORIGIN_REPORT_PATH` only if your own server should receive reports about
  rejected addresses. Without it nothing is recorded and nothing is sent.
- `src/policy.mjs` holds the accepted keys. They fit a service behind Cloudflare.
  With another certificate authority, replace the list.
- `src/node-dial.mjs` is the entry: `fetchVerified`, `createVerifiedAgent`,
  `dialVerified`.

```sh
npm test
```
