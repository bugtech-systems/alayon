# postgres:16-alpine with the pgvector extension compiled in.
#
# The server shares one Postgres between Alayon POS and this AI stack. POS runs on
# postgres:16-alpine; this image keeps the same base (Alpine, musl, same collations), so it can
# replace that image on the existing data volume without a dump/restore or REINDEX.
#
#   docker build -t alayon-postgres:16-alpine-pgvector docker/postgres-pgvector
#
# Then set the POS stack's db service to image: alayon-postgres:16-alpine-pgvector
# (see docs/server-deploy.md, "Shared database").
FROM postgres:16-alpine

ARG PGVECTOR_VERSION=0.8.1

RUN set -eux; \
    apk add --no-cache --virtual .build-deps build-base $DOCKER_PG_LLVM_DEPS git; \
    git clone --depth 1 --branch "v${PGVECTOR_VERSION}" https://github.com/pgvector/pgvector.git /tmp/pgvector; \
    cd /tmp/pgvector; \
    make OPTFLAGS=""; \
    make install; \
    cd /; rm -rf /tmp/pgvector; \
    apk del .build-deps
