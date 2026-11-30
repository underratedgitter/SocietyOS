FROM postgres:17.11-alpine3.24
ARG TARGETARCH
RUN apk add --no-cache bash gcompat gnupg \
    && apk add --no-cache --virtual .wal-g-download curl \
    && case "$TARGETARCH" in \
         amd64) arch=amd64; sha=965a7147852435bc4b54f272799b63df826b54ef65cf7c4fc688c82b96c0c4eb ;; \
         arm64) arch=aarch64; sha=89f0cea535eed8c5b742358bff5151e65b302eab90689d0afb38750f8d505936 ;; \
         *) echo "Unsupported WAL-G architecture: $TARGETARCH" >&2; exit 1 ;; \
       esac \
    && curl --fail --silent --show-error --location --retry 3 \
       "https://github.com/wal-g/wal-g/releases/download/v3.0.9/wal-g-pg-20.04-$arch" \
       --output /usr/local/bin/wal-g \
    && echo "$sha  /usr/local/bin/wal-g" | sha256sum -c - \
    && chmod 755 /usr/local/bin/wal-g \
    && wal-g --version \
    && apk del .wal-g-download
COPY --chmod=755 backup-postgres-entrypoint.sh /usr/local/bin/backup-postgres-entrypoint
COPY --chmod=755 backup-postgres-job.sh /usr/local/bin/backup-postgres-job
COPY --chmod=755 restore-postgres-pitr.sh /usr/local/bin/restore-postgres-pitr
