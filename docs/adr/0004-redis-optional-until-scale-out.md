# Redis is optional until the API scales out

The v2 design's session store assumes Redis. Compose runs Redis by default as the hot session cache, but the API must keep working without `REDIS_URL`, because Postgres holds the durable copy of every session. We run one API process per deployment, so we don't make Redis a hard requirement. It becomes required only when a deployment runs more than one API process. Don't add code paths that only work when Redis is present.
