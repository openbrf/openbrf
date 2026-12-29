---
"@openbrf/api": patch
---

An upgrade of a plugin that no longer accepts one saved setting, for example by
removing an option from a list, no longer discards the rest of that plugin's
settings, API keys included. Only the refused setting now falls back to its
default, or is left unset; the settings form and the plugin read all the others
as they were saved.
