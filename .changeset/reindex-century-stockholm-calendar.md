---
"@openbrf/api": patch
"@openbrf/shared": patch
---

The reindex that gives a personal identity number stored without its century
the century it was written with now reads its years, and the 1 January and
31 December it compares against, on the Stockholm calendar instead of the
server's own clock. On a server set to a time zone ahead of Stockholm's, such
as Finland's, it read 31 December as 30 December. A number with a birth date
on 31 December could then be given the wrong century, 20 where it should be
19, and a number with no doubt about its century could be logged for a check.
Servers on UTC or Stockholm time were not affected. The reindex runs only for
numbers stored before the first release.

The check that asks for a century for a number written without one compares
the reading a year earlier and a year later with today's. It now moves that
year on the Stockholm calendar too. On a server not on Stockholm time, a check
made around a clock change could compare against the day next to the one a
year away.
