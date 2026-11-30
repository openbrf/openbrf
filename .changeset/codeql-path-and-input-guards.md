---
"@openbrf/api": patch
"@openbrf/shared": patch
---

The API checks three more inputs itself instead of relying only on the request
schemas in front of it. The theme store now checks that every directory it
reads, writes or moves is a single directory directly under the theme root, so
a theme id such as `..`, one with a slash, or one of the store's own staging
names reaches nothing on the data volume. The day a transfer's reporting window
opens on is now chosen by a `switch` over the cases of 3 kap. 3 §, not by
looking up the requested case as a key on an object. The shared functions that
scan free text for personal identity numbers, and that normalize it, now reject
a value that is not a string before they iterate over it. Valid requests behave
as before.
