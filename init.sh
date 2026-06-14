#!/bin/bash
docker run -it -v xxx_tempo_data:/tmp/grafana/tempo busybox chown -R 10001:10001 /tmp/grafana/tempo
