---
"@openbrf/api": patch
---

The plugin installer no longer gives npm the archive it downloaded. It unpacks
the verified archive with node-tar 8, keeping regular files only, reads the
package.json from those files, and packs the same files into a new archive,
which is the one npm installs. npm therefore unpacks exactly the files the
installer checked, and the links and unusual headers a downloaded archive may
hold never reach the node-tar that npm bundles. An archive whose file names
hold a control character or a backslash is now refused as unreadable.

The API's own `tar` moves from 7.5.22 to 8.0.5, the first release with fixes for
the advisories reported against node-tar 7. The image build no longer requires
that version to match the one the npm in the image bundles.
