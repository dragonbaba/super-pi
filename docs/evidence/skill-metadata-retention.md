# Skill metadata retention

The CLI skill catalog needs the name and description during a session. Plain YAML scalars can reference the backing string of the document. A 24-entry catalog of 1 MiB skill bodies retained 24,153,094 bytes after GC in the regression with the previous build. The candidate retained 41,336 bytes on the same Windows / Node 26.13 machine. All 24 descriptions and names were present.

Copy the decoded frontmatter name and description when admitting a skill to the catalog. UTF-16 copying preserves JavaScript string contents. The execution harness that returns a skill's full body has different ownership and still provides the content to its callers.

In a separate equal-workload measurement, external memory above the warmed baseline fell from 25,168,092 to 56 bytes with the catalog held. CPU for the measured discovery and GC sequence was 30 / 16 ms. Releasing the catalog brought external memory within 1,428 bytes of baseline in both runs. This change runs at discovery, outside interactive rendering and provider streaming.

Run `node --test tests/skill-metadata-retention.test.ts` after the offline build. The regression measures both external and V8 heap memory while retaining and checking the skill records.
