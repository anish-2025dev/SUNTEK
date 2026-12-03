#!/bin/sh
# SeaweedFS S3 gateway for development and CI (ADR 0008). Credentials come from the environment.
# Each bucket is a collection that grows 7 volumes on first write; 40 slots fit several buckets
# (volumes are not preallocated, so unused slots cost no disk).
set -eu
: "${S3_ACCESS_KEY:?}" "${S3_SECRET_KEY:?}"
umask 077
cat > /tmp/s3.json <<JSON
{"identities":[{"name":"suntek-dev","credentials":[{"accessKey":"${S3_ACCESS_KEY}","secretKey":"${S3_SECRET_KEY}"}],"actions":["Admin","Read","Write","List","Tagging"]}]}
JSON
exec weed server -s3 -s3.config=/tmp/s3.json -dir=/data -master.volumeSizeLimitMB=64 -volume.max=40
