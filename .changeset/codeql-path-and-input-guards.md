---
"@openbrf/api": patch
"@openbrf/shared": patch
---

The API checks three more inputs itself instead of relying only on the request
schemas in front of it. The theme store now accepts a theme id only when it is
one literal directory name: an id with a slash or backslash, a path such as
`other/../example-theme` that only resolves to a directory under the theme
root, `.`, `..`, an empty id and any id that starts with a dot, which includes
the store's own staging names, is refused before it reaches the data volume.
The path of every file it reads or writes inside a theme's directory is checked
to stay inside it as well. The day a transfer's reporting window opens on is now
chosen by a `switch` over the cases of 3 kap. 3 §, not by looking up the
requested case as a key on an object. The shared functions that scan free text
for personal identity numbers, and that normalize it, now reject a value that is
not a string before they iterate over it. Valid requests behave as before.
