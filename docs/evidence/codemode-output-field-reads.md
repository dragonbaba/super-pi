# Reading fields from a captured JSON document

Each independent file-backed read verifies the producer-issued file and parses its complete JSON. Adjacent rows can already use one offset/limit page. A request for scattered fields can now supply an ordered list of exact paths. The host reads and validates the file once for that call and applies the existing response budget to the combined values. A later call still verifies the file, including after a successful batch.

On Windows, eight selections of the same sixteen scattered rows from a 2,135,204-byte ASCII JSON file returned 128 identical rows through the production output owner. Single-field calls made 128 parses (273,306,112 input bytes). Batched calls made eight (17,081,632 input bytes). CPU samples were 609/32 ms. Heap peaks above baseline were 15,628,296/17,658,528 bytes and post-GC deltas were -4,686,896/+158,040 bytes. GC timing affects these samples. Both closed owners retained zero records. Each batch stages one array of references to selected fields and releases its parsed tree after bounded encoding.

Run `node --experimental-strip-types --test tests/codemode-data-output.test.ts tests/codemode-session.test.ts tests/codemode-output.test.ts` and `npm run test:hot`. Fixtures cover tampering after a successful batch, missing paths, shared response quota, cancellation, branch expiry and the production QuickJS bridge.
