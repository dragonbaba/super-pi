# Gemini signature encoding during replay

The Google SDK received a thinking part, an empty signed text part and a tool call from a local Gemini-compatible HTTP fixture. On the follow-up it retained the standard padded signature but dropped the empty part and omitted the URL-safe tool signature. Four of twelve contract cases failed before the change.

Google and Vertex share the same history converter. It now accepts both alphabets and optional padding, returning the original string on its original part. Invalid encodings and signatures from a different model stay out of the request. These encodings follow the bytes representation in [ProtoJSON](https://protobuf.dev/programming-guides/json/#representation-of-each-type).

After building, run `node --test tests/provider-contract/gemini-signed-history.contract.test.ts`. These tests capture the SDK's next HTTP request with fixture data. An additional loopback HTTP run preserved all three parts and their distinct signatures. No paid endpoint was exercised.

A request-setup benchmark replayed a 4,004-character signature 32,000 times on one Windows host. For equivalent standard input, CPU was 249/155 ms before/after, p95 per 1,000 conversions was 5.11/5.17 ms, sampled peak heap above baseline was 4.44/4.40 MB and post-GC heap above baseline was 230/226 KB. URL-safe output changed from zero to 32,000 correct replays, with 266 ms CPU and 2.7 KB retained above baseline on the fixed version. Validation reuses module-scoped regexes and creates no decoded buffer or cache.
