# Session search verification

Use synthetic records and a loopback memory service. Keep each request scoped to its caller and graph. Run the MCP tests against source and the stdio check against the rebuilt plugin.

| Case | Expected behavior | Test |
| --- | --- | --- |
| Normal | Find meetings and conversations by name and period, read in order, then check dated evidence against full text. | Bundle workflow |
| Boundaries | Local days include both ends across clock changes. Explicit offsets and one-sided ranges work. Invalid dates, zones, kinds and limits stop before retrieval. | Period properties and input validation |
| Permissions | Preserve bearer, graph and receipt. Withhold restricted names, ignore extra fields and keep errors and logs free of content. | Visibility model, scoped calls and bundle workflow |
| Failure | Missing list endpoint gives upgrade guidance. Ordinary search and recall still work. Explicit null times in a period carry a warning. Omitted times stay absent. Partial or unavailable meaning search adds retry guidance. | Legacy service and undated hits |
| Concurrency and order | Interleaved callers retain their own results, page order and cursors. | Shuffled responses |
| Retry | A deadline cancels retrieval. An explicit retry keeps the same filters and cursor. | Retry property and deadline |

## Period regression cases

| Case | Expected behavior |
| --- | --- |
| Normal | Tokyo and Seoul cover 24 hours. Ordered or equal fractions in one second produce identical integer bounds. |
| Calendar boundary | Check both sides of Santiago's April and September changes, New York's 23 and 25 hour days, and Havana's first repeated midnight. Adjacent days meet exactly one second apart. |
| Precision boundary | Compare every decimal place, including after offset conversion. A date includes all fractions of its last second. |
| Failure | Reject explicit times in Santiago and New York gaps and reversed fractions before retrieval. |
| Outside the parser | Permissions, retries and concurrent callers depend on requests and shared state. Parsing has neither. The separate workflow tests above exercise those behaviors. |

Before the fix, seven of 27 session search tests failed. Santiago September 5 ended at 1788663599 instead of 1788667199, and September 6 raised a clock change error in both the parser and installed bundle. Three reversed ranges passed validation. Amman selected the later midnight and Apia lost the last day before a skipped date.
