# Preview load test

The workload uses the development seed from [the preview deployment guide](../../docs/DEPLOYMENT.md#preview-stack). Use a disposable Compose project with throwaway secret files. Bind Nginx to loopback and start with a fresh database each time. The script creates passes, consumes passes during verification, and is limited by the number of seeded flats.

From the repository root, after provisioning the preview secret files:

```sh
export NGINX_HTTP_BIND=127.0.0.1:62080
export BACKUP_S3_URI=s3://preview-unused/preview  # placeholder; preview never archives
docker compose --env-file /dev/null -p obs-preview \
  -f docker-compose.prod.yml -f docker-compose.preview.yml \
  -f docker-compose.observability.yml up -d --build --wait
docker compose --env-file /dev/null -p obs-preview \
  -f docker-compose.prod.yml -f docker-compose.preview.yml \
  -f docker-compose.observability.yml exec -T api node_modules/.bin/tsx prisma/seed.ts
docker run --rm --name obs-k6 --network obs-preview_private \
  -v "$PWD/tests/load:/scripts:ro" grafana/k6:1.8.2 \
  run --quiet /scripts/preview.js
```

With a local k6 binary, use `BASE_URL=http://127.0.0.1:62080 k6 run tests/load/preview.js`. If you override the seed's simulator token, pass the matching `SEED_SIMULATOR_TOKEN` to k6. From a clean preview, setup signs in ten residents and one guard, finds the simulator gate, and makes 44 separate QR passes for verification, including spares for arrivals at the end of the scenario.

| Scenario | Arrival rate | HTTP p95 limit |
| --- | ---: | ---: |
| Plain resident login | 1/s | 1,000 ms |
| Visitor pass creation | 2/s | 500 ms |
| Guard verification | 20/min | 500 ms |
| Kiosk verification | 20/min | 500 ms |
| Resident dashboard | 6/s with three reads each | 350 ms |

The scenarios run concurrently for one minute. Each scenario requires fewer than 1% HTTP failures and more than 99% successful behavior checks. The suite also requires zero dropped iterations. The kiosk check requires an authorized decision and an issued gate command. The run excludes MFA and physical controller acknowledgement.

After collecting results, tear down this disposable project and remove its throwaway secret files.

```sh
docker compose --env-file /dev/null -p obs-preview \
  -f docker-compose.prod.yml -f docker-compose.preview.yml \
  -f docker-compose.observability.yml down --volumes
```

See [recorded results](../../docs/CAPACITY.md).
