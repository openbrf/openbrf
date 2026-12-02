---
"@openbrf/api": minor
---

The bundled database moves from PostgreSQL 18 to PostgreSQL 19, and the move
needs a manual step. `docker-compose.prod.yml` now runs the PostgreSQL 19
image, which does not start on a volume holding a PostgreSQL 18 database: it
names the old data directory and exits without creating a database, and the
deploy steps and the application, which wait for it, do not start either.
Nothing is lost, and nothing runs until the data has been moved.

Upgrade with the steps in `docs/backup-and-restore.md`, "Moving between
PostgreSQL major versions", which take the place of the first three steps of
the upgrade in `docs/deployment.md`. They stop the application, back up the
database and the data volume and run a sanity check on both halves (the dump
is read in full, so one cut short stops the procedure before the upgrade; the
archive is only checked to be readable by `tar`, which does not notice one cut
at a file boundary, so the guide does not show that the archive holds every
file), check the key's copies, and
move the data with `pg_upgrade` into a new directory on the same volume. The
PostgreSQL 18 database stays where it is, unchanged, and is the rollback: the
same section says how to start the previous release on it again. Do not
delete or recreate the database volume to get past the refusal: that deletes
the member and apartment registers.

An instance whose database is on a server of its own never starts the bundled
database and has nothing to move.

The deploy's check of the settings stored for the schema owner and the
database now also accepts `min_eager_agg_group_size`, a planner cost constant
PostgreSQL 19 adds, which changes only which plan the planner picks.
