# Backing up an Open BRF instance

**Two rules. The encryption key is backed up once, when the instance is first
started, and kept apart from every backup. The database and the data volume are
backed up together, in the same job, at the same time, and without the key.**

Contact details and personal identity numbers are encrypted before they are
written (ADR 0002), and so is every stored file - documents, photographs,
attachments mailed to the board, the website's pictures and the logo (ADR 0015).
The key that decrypts all of it lives on the data volume, at
`/data/keys/field-encryption.key`. The names and postal addresses in the member
register are stored in plaintext on purpose - the statutory register has to be
searchable and printable - and so are the names, types and sizes of the stored
files.

Both halves of the first rule matter, and they fail in opposite directions:

- **A backup without the key cannot be read.** A database dump holds the
  encrypted columns as ciphertext, and the archive of the data volume holds the
  stored files as ciphertext. Without the key nothing can ever read them again:
  there is no recovery path, no reset, and no support address that can help.
- **A backup that carries the key opens everything in it.** Whoever gets hold of
  such a backup reads every encrypted column and every stored file, and the
  encryption protected nothing. That is why the key is kept out of every
  recurring backup and held somewhere else.

The key never changes, because there is no key rotation yet, so the copy made on
the first day is the key every backup ever taken needs.

The instance is built to make a missing key loud rather than silent. On any boot
after the first, a missing key file stops the container with an explanation
instead of generating a new one, because the usual cause is a volume that was
not mounted rather than a genuine first start.

## What has to be backed up

| What                                               | Where                                                               | When, and where it goes                                                                                                                                                                                     |
| -------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The encryption key                                 | `/data/keys/field-encryption.key` on the `instance-data` volume     | Once, on the first day, into two copies held apart from the server and from the backups. See "Keeping the key"                                                                                              |
| The database                                       | the `postgres-data` volume, through `pg_dump`                       | Every backup: the registers, the accounts, the audit log                                                                                                                                                    |
| The data volume, without `keys/` or `credentials/` | `/data/uploads`, `/data/plugins`, `/data/themes`                    | Every backup, together with the database: the stored files, and the plugins and themes the instance runs                                                                                                    |
| The storage bucket                                 | the bucket in `OPENBRF_S3_BUCKET`, when `OPENBRF_STORAGE_DRIVER=s3` | Every backup, together with the database, copied into a bucket held apart from it. The stored files are there and not in `/data/uploads`, so `data.tar` holds none of them. See "With S3 storage"           |
| The environment file                               | `.env.production` next to the compose file                          | With the backups, for `BETTER_AUTH_SECRET`, and the database passwords if it sets them - unless it holds `OPENBRF_ENCRYPTION_KEY`, in which case it holds the key and is kept with the key's copies instead |

Three things are deliberately **not** in that list. The application image is
rebuilt from the repository, and the PostgreSQL data directory itself is never
copied file by file: a directory copied out from under a running server is not a
consistent backup, and it is not portable across major PostgreSQL versions.
Always dump. And the database passwords the deploy generated - on the
`superuser-credentials` and `owner-credentials` volumes and in
`/data/credentials` - are left out: a restore into a new stack generates new
ones, and the dump restores without any of them
([deployment.md](deployment.md#the-database-passwords)).

## Keeping the key

Copy the key out once, on the day the instance is first started, and before
anything is stored in it. A one-off container reads it, as the backup script
below does, and the copy goes straight into a file on removable media rather
than onto a screen or into a terminal's scrollback.

```sh
#!/bin/sh
set -eu

# Where the copy goes. Mount the device at this path first.
DEVICE=/media/usb
KEY="${DEVICE}/openbrf-field-encryption.key"

compose() {
  docker compose -f docker-compose.prod.yml --env-file .env.production "$@"
}

# The device has to be mounted, and this is checked before anything opens the
# file: a directory that exists while nothing is mounted on it takes the copy
# onto the server's own disk, where the key sits beside the data it protects
# and inside whatever backs the host up, while whoever ran this believes a copy
# left the building. (A host without mountpoint(1) can ask
# `findmnt -rno TARGET "${DEVICE}"` instead.)
mountpoint -q "${DEVICE}" || {
  echo "${DEVICE} is not a mounted device; mount it and run this again" >&2
  exit 1
}

(umask 077; compose run --rm --no-deps -T --entrypoint sh app \
  -c 'cat /data/keys/field-encryption.key' > "${KEY}")

# The check above proves a device was mounted, not that the bytes arrived, so
# the copy is read back and compared. cmp says nothing when the two are equal.
compose run --rm --no-deps -T --entrypoint sh app \
  -c 'cat /data/keys/field-encryption.key' | cmp - "${KEY}"

echo "key copied to ${KEY}"
```

Unmount the device before taking it out. Until it is unmounted the bytes may
still be in the host's cache rather than on the device.

Make two copies, one device at a time, each written by that script with its own
device mounted at `DEVICE`. Keep them apart from each other, from the server and
from wherever the backups are stored - two board members holding one each is the
usual shape. Two, because a key nobody can find loses the very restore it
exists for, and losing it loses every encrypted field and every stored file. A
copy written at any later time is written the same way, mount check and read-back
included.

If the key is supplied through `OPENBRF_ENCRYPTION_KEY` instead, it is not on
the volume at all: `.env.production` holds it, and that file is kept the way the
key's copies are, out of the backups.

## Taking a backup

The script below produces one directory holding a dump and the data volume,
which is the unit that has to be restored together. The key is not in it.

**The application is stopped for the length of it, and that is the point.** The
database and the data volume hold two halves of the same instance: a row names
an uploaded file, and the file lives on the volume. Taken while the application
is writing, the dump and the archive describe two different moments, and a
restore can produce rows pointing at files that are missing or at an older
version of them. The database container keeps running, because the dump comes
out of it.

```sh
#!/bin/sh
set -eu

compose() {
  docker compose -f docker-compose.prod.yml --env-file .env.production "$@"
}

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="./backups/${STAMP}"
mkdir -p "${OUT}"
chmod 700 "${OUT}"

# Nothing writes from here until the trap puts the application back, whether
# this script finished or failed.
compose stop app
trap 'compose start app' EXIT

# The database, as a custom-format dump so pg_restore can be selective.
compose exec -T db \
  pg_dump -U openbrf -d openbrf --format=custom \
  > "${OUT}/openbrf.dump"

# The data volume, without the key: a backup that carried it would open every
# encrypted column and every stored file in it. Without the runtime role's
# password either, which the next deploy generates again. One archive, from the
# same still moment. A one-off container, because the application's own is
# stopped; -T keeps a pseudo-terminal from rewriting the bytes of the archive on
# their way out.
compose run --rm --no-deps -T --entrypoint sh app \
  -c 'tar -cf - -C /data --exclude=./keys --exclude=./credentials .' \
  > "${OUT}/data.tar"

echo "backup written to ${OUT}"
```

`pg_dump` runs inside the database container, so its version always matches the
server. Do not run a `pg_dump` from the host or from the application container
against a newer server; it refuses, and rightly.

An instance that cannot be paused at all needs the two halves snapshotted
together at the storage layer - one filesystem or volume snapshot covering both
volumes at one instant - and a dump taken from that snapshot afterwards.
Anything else is two backups of two different moments.

### With S3 storage

With `OPENBRF_STORAGE_DRIVER=s3` the stored files are objects in the bucket, so
the archive above holds none of them, and the bucket has to be copied as part of
the same backup. Copy it into a bucket held apart from it - another account, or
another provider - while the application is still stopped, so the objects and
the dump describe the same moment. Versioning or replication inside the same
bucket or account is not a backup of it: it goes when the bucket or the account
does.

The bucket in `OPENBRF_S3_BUCKET` has to hold this instance's objects and
nothing else. The copy takes the whole bucket, and the restore below puts the
whole bucket back and deletes every object the copy does not hold, another
application's included.

Add this to the script above before the `echo`, with `BACKUP_BUCKET` naming the
bucket the copies go to. Both names have to be set in the shell that runs the
script: `--env-file` hands `.env.production` to Compose, not to the shell. The
AWS CLI is one way; any S3 client that copies every object will do, and
`--endpoint-url` points it at a provider other than AWS.

```sh
: "${OPENBRF_S3_BUCKET:?set OPENBRF_S3_BUCKET in this shell}"
: "${BACKUP_BUCKET:?set BACKUP_BUCKET in this shell}"
aws s3 sync "s3://${OPENBRF_S3_BUCKET}" "s3://${BACKUP_BUCKET}/${STAMP}/"
```

The copy holds the same files the data volume would, encrypted and not, so it is
kept the way the rest of the backup is (see "Storing a backup"), and its bucket
is restricted the same way.

## Storing a backup

The dump contains the housing cooperative's member register, with the names
and postal addresses of everyone in it in plaintext, and both halves carry what
the encryption leaves readable: the stored files' names and sizes, and the audit
log. The key is not in either, so the encrypted columns and the stored files in
them cannot be read by whoever holds the backup alone.

- Encrypt the backup at rest, and hold the passphrase somewhere other than the
  server being backed up.
- Keep at least one copy off the machine. A backup on the same disk protects
  against a mistake, not against a failure.
- Restrict who can read it the way you would restrict who can read the register
  itself, because it is the register.
- Test a restore, with the key taken from where it is kept. An untested backup
  is a belief, not a backup, and a restore test is the only proof that the
  key's copies are where they should be.

## Restoring

Into an empty stack:

```sh
# 1. Start the database alone, so nothing writes while the restore runs. Its
#    volume is new, so the superuser-password service generates the
#    superuser's password before it starts.
docker compose -f docker-compose.prod.yml --env-file .env.production up -d db

# 2. Put the data volume back. -T for the same reason as in the backup: a
#    pseudo-terminal would rewrite the bytes of the archive on their way in.
docker compose -f docker-compose.prod.yml --env-file .env.production run --rm \
  --no-deps -T --entrypoint sh app -c 'tar -xf - -C /data' < backups/<stamp>/data.tar

# 3. Put the key back from where it is kept, readable by the application alone.
#    Not needed when the key is supplied through OPENBRF_ENCRYPTION_KEY. The
#    application refuses to start without it, which is the behaviour that keeps
#    a half restore from writing ciphertext nothing can read.
docker compose -f docker-compose.prod.yml --env-file .env.production run --rm \
  --no-deps -T --entrypoint sh app \
  -c 'umask 077 && mkdir -p /data/keys && cat > /data/keys/field-encryption.key' \
  < /media/usb/openbrf-field-encryption.key

# 4. Restore the database, as the superuser and without the dump's owners and
#    grants: they name the schema owner and the runtime role, which a new
#    volume does not have yet. pg_restore exits 0 when it succeeds, so any error
#    here is one to read.
docker compose -f docker-compose.prod.yml exec -T db \
  pg_restore -U openbrf -d openbrf --clean --if-exists --no-owner --no-acl \
  < backups/<stamp>/openbrf.dump

# 5. Start the application. The schema-owner service creates the schema owner,
#    with a password it generates, and gives it the restored schema, which the
#    superuser owns after step 4, and the migrate service then applies any
#    migrations the restored database is missing, reinstalls the job schema,
#    and creates the runtime role, with a password it generates, and grants it
#    its privileges again before the application starts. A reverse proxy on
#    the host needs docker-compose.host-port.yml as well, as on every `up`
#    (deployment.md, "Behind a reverse proxy"): without it the restored
#    application publishes no port.
docker compose -f docker-compose.prod.yml --env-file .env.production up -d
# or, with a reverse proxy on the host, instead of the line above:
#   docker compose -f docker-compose.prod.yml -f docker-compose.host-port.yml \
#     --env-file .env.production up -d
```

With S3 storage, put the bucket back before step 5, from the copy with the same
stamp as the dump, with both bucket names set in the shell as for the backup.
`--delete` removes objects written after that backup, which no restored row
names, and anything else in the bucket, which is why the bucket holds this
instance's objects alone:

```sh
: "${OPENBRF_S3_BUCKET:?set OPENBRF_S3_BUCKET in this shell}"
: "${BACKUP_BUCKET:?set BACKUP_BUCKET in this shell}"
aws s3 sync --delete "s3://${BACKUP_BUCKET}/<stamp>/" "s3://${OPENBRF_S3_BUCKET}"
```

If you manage the runtime role yourself (`DATABASE_URL_RUNTIME`), the migrate
service leaves it alone, so the grants step 4 skipped are yours to give it
again before step 5, as
[deployment.md](deployment.md#upgrading-to-a-separate-schema-owner) describes.

The key from its own place, the dump and the archive from **one** backup. A
database from one backup and an archive from another describe two different
moments, and a key other than the one the instance was first started with
decrypts nothing: the failure looks like corrupt data and missing files rather
than like a mismatch.

`BETTER_AUTH_SECRET` is not needed to read the data, but changing it signs
everyone out, so restore the environment file too unless you mean to.

### Licences for paid plugins

A restore keeps the instance's licences. A licence for a paid plugin is bound
to the instance's id and instance key (ADR 0042), and both are rows in the
database, so a restore on another host, a move to a hosted instance or a new
domain keeps them and every licence entered. The private half of the instance
key is one of the columns the encryption key protects: a database restored
without the key it was written under still verifies its licences, and can
present none of them to an issuer's service.

An import is not a restore. An instance set up afresh, with the association's
data imported rather than its database restored, has a new id and key, and its
licences have to be reissued for them. `openbrf licence list` shows the line
to give the issuer.

If the instance key leaked, for example to a plugin that turned out to be
hostile, remove what leaked it first and then replace the key:

```sh
openbrf licence replace-key "the reason, for the audit log"
```

The private key is replaced in the database; a backup taken before still holds
the old one. The instance keeps its id, unless `--new-id` gives it a new one as
well. Every licence entered names the old key, so none applies until the issuer
reissues it for the new id and key, which `openbrf licence list` shows. Ask the
issuer to revoke the old licence ids too: whoever holds the old key can present
them until it does. Replacing the key does not help when the encryption key
leaked with the database, because the new private key is encrypted under it as
well.

## Before an upgrade

Take the ordinary backup above immediately before every upgrade. It already
stops the application for its length, which an upgrade needs anyway: the
migrations of the new release must not run while the old one is still
writing. That backup is the rollback. An upgrade that moves the bundled
database to a new PostgreSQL major version takes its backup, and rolls back,
as [Moving between PostgreSQL major versions](#moving-between-postgresql-major-versions)
says instead.

An upgrade that fails leaves the database between two releases, and a start
of the new release can already have rewritten stored files on the data volume.
Rolling back is therefore the restore above, both halves from that one backup,
with `OPENBRF_VERSION` set to the exact version that was running before - not
its release line, which by then names the newer release.
Restoring the database alone, or starting the previous release against the
newer database, is not a rollback ([deployment.md](deployment.md), "What
happens on every start").

**From 0.1.0 on, each start closes the instance's database to every role but
its own two.** A database grants `CONNECT` to every role on the server when it
is made, and the start that constrains the runtime role revokes that grant. A
separate role that backs the database up or monitors it - anything but the
owner and the runtime role - can no longer connect after the first start of
such a release, until the owner grants it:
`GRANT CONNECT ON DATABASE <database> TO <role>`. The backup above runs as the
owner and is not affected.

## Moving between PostgreSQL major versions

A PostgreSQL data directory is not portable across major versions, so a volume
created by an earlier major cannot simply be mounted into a newer server. Move
real data by dump and restore, or with `pg_upgrade`. Recreating the volume is
never the answer: it deletes the member and apartment registers, which the
housing cooperative is legally obliged to retain and to produce on request.

A release whose `docker-compose.prod.yml` moves the bundled database to a new
major version says so in its release notes. Started on the old volume, the new
server refuses: it names the old major's directory and exits without creating
a database, and the deploy steps and the application, which wait for it, do not
start either. Nothing is lost, and nothing runs until the data has been moved.
The steps below move it, and they take the place of steps 1 to 3 of
[the upgrade](deployment.md#the-upgrade-step-by-step). An instance on a
database server of its own never starts the bundled database and has nothing to
move here; the server's version is its operator's.

They move the data with `pg_upgrade`, on the same volume. The database image
keeps each major's cluster in a directory of its own,
`/var/lib/postgresql/<major>/docker`, so the new cluster is made beside the old
one, in an empty directory, and the old one stays where it is, unchanged. That
old directory is the rollback. Nothing below removes it, and the volume is never
recreated.

`pg_upgrade` copies the data rather than linking it, so the volume needs as much
free space again as the database takes. The first of these says how much the
database takes, the second how much is free on the disk that holds Docker's
volumes, `/var/lib/docker` on most hosts:

```sh
docker compose -f docker-compose.prod.yml --env-file .env.production \
  exec db du -sh /var/lib/postgresql
df -h /var/lib/docker
```

**1. Keep the running release's files.** They are the rollback, and the upgrade
reads the old server's image from them. Run this before anything is replaced:

```sh
mkdir -p previous
cp docker-compose.prod.yml .env.production previous/
# With a reverse proxy on the host, its override as well:
cp docker-compose.host-port.yml previous/
```

**2. Check that the key's copies are where they should be.** A restore needs
the key, and this is the last moment it can be read from the volume, should a
copy turn out to be missing. With the device that holds one mounted at
`/media/usb`, `cmp` says nothing when the copy and the key are the same:

```sh
docker compose -f docker-compose.prod.yml --env-file .env.production \
  run --rm --no-deps -T --entrypoint sh app \
  -c 'cat /data/keys/field-encryption.key' \
  | cmp - /media/usb/openbrf-field-encryption.key
```

Not needed when the key is supplied through `OPENBRF_ENCRYPTION_KEY`; keep the
`.env.production` that holds it, as always.

**3. Stop the application, back up, and stop the database.** This is the
backup of [Taking a backup](#taking-a-backup), with three differences. The
application is not started again at the end: nothing may write between the
backup and the move, or the backup is no longer the rollback. Both halves get a
sanity check once written, which is not a proof: the dump is read in full,
and the archive is only checked to be readable by `tar`. A test restore of
[Storing a backup](#storing-a-backup) shows that what was written can be read
back, and this guide does not compare the archive with the stopped volume. And
every table's row count is written beside them, to compare with the new
server's. Run it with the running release's files still in place:

```sh
#!/bin/sh
set -eu

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="./backups/${STAMP}"
mkdir -p "${OUT}"
chmod 700 "${OUT}"

# The application stays stopped until the upgrade has been checked.
docker compose -f docker-compose.prod.yml --env-file .env.production stop app

docker compose -f docker-compose.prod.yml --env-file .env.production \
  exec -T db pg_dump -U openbrf -d openbrf --format=custom \
  > "${OUT}/openbrf.dump"
docker compose -f docker-compose.prod.yml --env-file .env.production \
  run --rm --no-deps -T --entrypoint sh app \
  -c 'tar -cf - -C /data --exclude=./keys --exclude=./credentials .' \
  > "${OUT}/data.tar"

# A sanity check of both halves, not a proof, and a failure stops the script
# before the upgrade. pg_restore --list would read only the dump's table of
# contents and pass a dump cut off within its table data; --file=- reads every
# data block and discards the converted output, so such a dump fails. It shows
# that the dump is complete, not that it restores. tar -tf fails on a file cut
# inside a member, but an archive cut at a member boundary lists without the
# members after it, so it shows only that the archive is readable, not that it
# holds every file. A test restore shows that the dump restores.
docker compose -f docker-compose.prod.yml --env-file .env.production \
  exec -T db pg_restore --file=- < "${OUT}/openbrf.dump" > /dev/null
tar -tf "${OUT}/data.tar" > /dev/null

# Every table's row count, to compare once the data has been moved. The query
# is kept beside the counts, so that the comparison asks the same one.
cat > "${OUT}/row-counts.sql" <<'SQL'
SELECT format('SELECT %L, count(*) FROM %I.%I',
              n.nspname || '.' || c.relname, n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p')
  AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\_%'
ORDER BY n.nspname, c.relname \gexec
SQL
docker compose -f docker-compose.prod.yml --env-file .env.production \
  exec -T db psql -U openbrf -d openbrf -X -A -t -v ON_ERROR_STOP=1 \
  < "${OUT}/row-counts.sql" > "${OUT}/row-counts.txt"

# The whole stack, the database last: pg_upgrade refuses a cluster that was
# not shut down cleanly.
docker compose -f docker-compose.prod.yml --env-file .env.production stop

echo "backup and row counts written to ${OUT}"
```

With S3 storage, copy the bucket as well, before the last command, as in
[With S3 storage](#with-s3-storage). Store the backup as
[Storing a backup](#storing-a-backup) says before you go on. Use `stop`, as
here, and never `down -v`: `-v` deletes the volumes.

**4. Take the target release's files**, as in step 2 of
[the upgrade](deployment.md#the-upgrade-step-by-step), and set
`OPENBRF_VERSION` to the target release, by its digest as in step 3 there.

**5. Move the data.** The script runs `pg_upgrade` in a one-off container of the
target release's database service, on the database's own volume. `pg_upgrade`
needs the old server's programs beside the new one's, and the new image does
not carry them, so they are first copied out of the image the instance ran,
which the previous release's file names, into a volume of their own that the
script removes at the end. The new cluster is made with the same superuser,
encoding, locale and data checksums as the old one, and with its
`pg_hba.conf`. `pg_upgrade` checks the two clusters before it changes
anything, and then copies every role, with its password, and every database.

```sh
#!/bin/sh
set -eu

OLD_IMAGE="$(sed -n 's/^ *image: *\(postgres:[^ ]*\) *$/\1/p' \
  previous/docker-compose.prod.yml)"
: "${OLD_IMAGE:?previous/docker-compose.prod.yml names no postgres image}"
BINARIES=openbrf-postgres-previous-binaries

docker run --rm --entrypoint sh -v "${BINARIES}:/out" "${OLD_IMAGE}" -c '
  mkdir -p /out/lib /out/share &&
  cp -a /usr/local/bin /out/ &&
  cp -a /usr/local/lib/postgresql /out/lib/ &&
  cp -a /usr/local/share/postgresql /out/share/'

docker compose -f docker-compose.prod.yml --env-file .env.production \
  run --rm --no-deps -T --entrypoint sh \
  -v "${BINARIES}:/opt/postgresql-previous:ro" db -s <<'UPGRADE'
set -eu
old_bin=/opt/postgresql-previous/bin
major() { "$1" --version | sed -n 's/^postgres (PostgreSQL) \([0-9]*\).*/\1/p'; }
old_major="$(major "${old_bin}/postgres")"
new_major="$(major postgres)"
old="/var/lib/postgresql/${old_major}/docker"
new="/var/lib/postgresql/${new_major}/docker"

if [ "${old_major}" = "${new_major}" ]; then
  echo "both releases run PostgreSQL ${new_major}: nothing to move" >&2
  exit 1
fi
if [ ! -s "${old}/PG_VERSION" ]; then
  echo "no PostgreSQL ${old_major} cluster at ${old}" >&2
  exit 1
fi
# Empty when the new server was started on the volume and refused: it makes
# the directory before it looks for an old cluster.
if [ -n "$(ls -A "${new}" 2>/dev/null)" ]; then
  echo "${new} is not empty, from an earlier attempt: move it aside first" >&2
  exit 1
fi

checksums=--data-checksums
if "${old_bin}/pg_controldata" "${old}" \
  | grep -q '^Data page checksum version: *0$'; then
  checksums=--no-data-checksums
fi

mkdir -p "${new}"
chown postgres:postgres "${new}"
chmod 700 "${new}"
# pg_upgrade's sockets, logs and scripts go in the container's own /tmp,
# which goes with it, and not on the volume.
cd /tmp
gosu postgres initdb --pgdata="${new}" --username="${POSTGRES_USER}" "${checksums}"
gosu postgres cp "${old}/pg_hba.conf" "${new}/pg_hba.conf"

set -- --old-bindir="${old_bin}" --new-bindir=/usr/local/bin \
  --old-datadir="${old}" --new-datadir="${new}" --username="${POSTGRES_USER}"
gosu postgres pg_upgrade "$@" --check
gosu postgres pg_upgrade "$@"
UPGRADE

docker volume rm "${BINARIES}"
```

It ends with `Upgrade Complete`. `pg_upgrade` then suggests running a script
that deletes the old cluster: do not. It is written into the container, which
is gone by then, and the old cluster is the rollback.

**6. Check the move before anything else starts.** Start the new database
alone, compare every table's row count with the ones step 3 wrote, and give the
new server the statistics `pg_upgrade` does not carry over. `<stamp>` is the
directory step 3 named; `diff` says nothing when every count is the same:

```sh
docker compose -f docker-compose.prod.yml --env-file .env.production \
  up -d --wait db
docker compose -f docker-compose.prod.yml --env-file .env.production \
  exec -T db psql -U openbrf -d openbrf -X -A -t -v ON_ERROR_STOP=1 \
  < backups/<stamp>/row-counts.sql > backups/<stamp>/row-counts-after.txt
diff backups/<stamp>/row-counts.txt backups/<stamp>/row-counts-after.txt
docker compose -f docker-compose.prod.yml --env-file .env.production \
  exec -T db vacuumdb -U openbrf --all --analyze-in-stages --missing-stats-only
docker compose -f docker-compose.prod.yml --env-file .env.production \
  exec -T db vacuumdb -U openbrf --all --analyze-only
```

**7. Start the instance**, with `docker compose -f docker-compose.prod.yml
--env-file .env.production up -d` (and `-f docker-compose.host-port.yml` for a
reverse proxy on the host), and check it as in step 4 of
[the upgrade](deployment.md#the-upgrade-step-by-step). The roles and their
passwords came over with the data, so the deploy steps connect as before.

`pg_upgrade` carries neither `postgresql.conf` nor settings made with
`ALTER SYSTEM`. The bundled database changes neither; if you did, make the
same changes on the new server.

Keep the old major's directory, and `previous/`, at least until a backup taken
under the new major has been restored in a test. The instance no longer reads
the old directory, but until then it is the way back to the old server without
a restore.

### Rolling back

If `pg_upgrade` stops with an error, the row counts differ, or the instance
fails the checks of step 7, go back to the old server. Its cluster is the one
step 3 stopped, unchanged, so the database comes back as it was then, together
with the data volume from the same backup.

Decide straight after step 7: whatever members write to the new server is not
in the old cluster, and a rollback loses it.

Roll back with this script, run as a script and not line by line, with
`<stamp>` replaced by the directory step 3 named. It stops at the first command
that fails. A check that fails before the first `stop` leaves the instance
as it was, running or stopped. Once the script has stopped it, a failure leaves
it stopped, and it does not start again until the script has run to its end:

```sh
#!/bin/sh
set -eu

ARCHIVE="backups/<stamp>/data.tar"

# Before anything changes: the archive's member list is read once, so one that
# tar cannot read stops here, and an override in use must have the copy step 1 kept,
# because the target release's copy may differ.
tar -tf "${ARCHIVE}" > /dev/null
if [ -f docker-compose.host-port.yml ] &&
  [ ! -f previous/docker-compose.host-port.yml ]; then
  echo "previous/ holds no docker-compose.host-port.yml from step 1" >&2
  exit 1
fi

# Stop everything.
docker compose -f docker-compose.prod.yml --env-file .env.production stop

# The new major's directory, set aside rather than deleted, so that no later
# start of the target release finds it and serves what it holds. Only under
# the target release's files: once the previous release's are back, as when
# the script runs again, the database service is the old one, and its
# directory is the old cluster.
if ! cmp -s docker-compose.prod.yml previous/docker-compose.prod.yml; then
  docker compose -f docker-compose.prod.yml --env-file .env.production \
    run --rm --no-deps -T --entrypoint sh db -c '
      new="/var/lib/postgresql/${PG_MAJOR}/docker"
      if [ -e "${new}" ]; then
        mv "${new}" "${new}.rolled-back-$(date -u +%Y%m%dT%H%M%SZ)"
      fi'
fi

# The previous release's files, with OPENBRF_VERSION at the exact version
# that ran before: not its release line, which may name a newer one by now.
# With a reverse proxy on the host, its override as well, from step 1: the
# main file publishes no port.
cp previous/docker-compose.prod.yml previous/.env.production .
set -- -f docker-compose.prod.yml
if [ -f previous/docker-compose.host-port.yml ]; then
  cp previous/docker-compose.host-port.yml .
  set -- "$@" -f docker-compose.host-port.yml
fi

# The data volume, as the backup of step 3 took it. The target release may
# have changed or added stored files, plugins and themes since, so what is on
# the volume is removed first, and the archive then puts back exactly what the
# backup held. keys/ and credentials/ are not in the archive and are kept, and
# the database lives on its own volume and is not touched.
docker compose -f docker-compose.prod.yml --env-file .env.production \
  run --rm --no-deps -T --entrypoint sh app -c '
    set -e
    find /data -mindepth 1 -maxdepth 1 \
      ! -name keys ! -name credentials -exec rm -rf -- {} +
    tar -xf - -C /data' \
  < "${ARCHIVE}"

docker compose "$@" --env-file .env.production up -d
```

If the archive cannot be extracted after all, the script stops before the
start, with the data volume cleared but for `keys/` and `credentials/`. Fix
what `tar` reports and run the script again: under the previous release's
files it sets nothing further aside, and it puts the data volume back from the
start.

With S3 storage, put the bucket back from the copy with the same stamp before
the last command, as in [Restoring](#restoring). To try the upgrade again later,
start again at step 1; the directory set aside stays on the volume until you
remove it.

## Key rotation

There is none yet. Rotating the encryption key means decrypting every encrypted
column and every blind index and rewriting them under a new key, and that
tooling is deliberately out of phase 1 (ADR 0002, ADR 0004). Until it exists,
treat the key as permanent: keep its two copies, and do not change it. When
rotation exists, the kept copies are replaced by the new key, and a backup taken
before the rotation still needs the key it was taken under.
