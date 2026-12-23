# Session search verification

Use synthetic records and a loopback memory service. Keep each request scoped to its caller and graph. Run the MCP tests against source and the stdio check against the rebuilt plugin.

| Case | Expected behavior | Test |
| --- | --- | --- |
| Normal | Find meetings and conversations by name and period, read in order, then check dated evidence against full text. | Bundle workflow |
| Boundaries | Local days include both ends across clock changes. Explicit offsets and one-sided ranges work. Invalid dates, zones, kinds and limits stop before retrieval. | Period properties and input validation |
| Permissions | Preserve bearer, graph and receipt. Withhold restricted names, ignore extra fields and keep errors and logs free of content. | Visibility model, scoped calls and bundle workflow |
| Failure | Missing list endpoint gives upgrade guidance. Ordinary search and recall still work. Missing evidence times carry a warning. | Legacy service and undated hits |
| Concurrency and order | Interleaved callers retain their own results, page order and cursors. | Shuffled responses |
| Retry | A deadline cancels retrieval. An explicit retry keeps the same filters and cursor. | Retry property and deadline |
