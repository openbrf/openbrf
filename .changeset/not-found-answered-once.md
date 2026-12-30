---
"@openbrf/api": patch
---

An address the API serves nothing at, under `/api` or on the website, is now
answered once. The server used to send its 404 a second time, which the client
never saw but which could leave an `ERR_HTTP_HEADERS_SENT` error in the server
log. The answer itself is unchanged.
