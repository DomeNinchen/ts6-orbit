#!/bin/bash
# Starts a throwaway TeamSpeak 6 server for the tests that need a real one, in CI and by hand (Linux with Docker):
#   scripts/ts6-test-server.sh [number]
# Server 1 listens on 9981 (voice), 30041 (files), 10091 (WebQuery) and 10031 (SSH query), server 2 on 9982, 30042,
# 10092 and 10032.
# Starting it again replaces it; to remove it: docker rm -f -v ts6-orbit-test-1
set -euo pipefail

# Pinned, so that a new TeamSpeak release cannot turn the tests red. Its built-in licence ends on 2027-02-01:
# set a newer version before that (the tests of the WebUI and of the backend use the same one).
image=teamspeaksystems/teamspeak6-server:6.0.0-beta15.1
key=CI_ONLY_not_a_real_api_key

n=${1:-1}
name=ts6-orbit-test-$n
query=$((10090 + n))
docker rm -f -v "$name" >/dev/null 2>&1 || true
# The host's network: TeamSpeak does not count quick queries from 127.0.0.1 as a flood. The key is in this
# public repository, so the query interfaces listen on nothing else.
docker run -d --name "$name" --network host \
  -e TSSERVER_LICENSE_ACCEPTED=accept \
  -e TSSERVER_DEFAULT_PORT=$((9980 + n)) -e TSSERVER_FILE_TRANSFER_PORT=$((30040 + n)) \
  -e TSSERVER_QUERY_HTTP_ENABLED=1 -e TSSERVER_QUERY_HTTP_PORT=$query -e TSSERVER_QUERY_HTTP_IP=127.0.0.1 \
  -e TSSERVER_QUERY_SSH_ENABLED=1 -e TSSERVER_QUERY_SSH_PORT=$((10030 + n)) -e TSSERVER_QUERY_SSH_IP=127.0.0.1 \
  -e TSSERVER_QUERY_ADMIN_API_KEY=$key -e TSSERVER_QUERY_ADMIN_PASSWORD=$key "$image" >/dev/null

ready=
for _ in $(seq 1 150); do
  if curl -s -m 2 -H "x-api-key: $key" "http://127.0.0.1:$query/1/whoami" | grep -q '"code":0'; then ready=1; break; fi
  sleep 0.2
done

# An expired version does not start any more, so say early and by name what will be the matter.
ends=$(docker logs "$name" 2>&1 | sed -n 's/.*ending date *: //p' | head -n 1)
if [[ -n "$ends" ]]; then
  days=$((($(date -d "$ends" +%s) - $(date -d "${TODAY:-now}" +%s)) / 86400))
  hint="the licence built into $image ends on $(date -d "$ends" +%F). Set a newer version in scripts/ts6-test-server.sh."
  if [[ "$days" -lt 0 ]]; then echo "::error::$hint"; exit 1; fi
  if [[ "$days" -le 14 ]]; then echo "::warning::$hint"; fi
fi
if [[ -z "$ready" ]]; then
  docker logs "$name" 2>&1 | tail -n 30
  echo "::error::TeamSpeak ($image) did not answer within 30 seconds. ${ends:+Its licence ends on $ends.}"
  exit 1
fi
echo "$name is ready: voice $((9980 + n)), WebQuery $query, licence until ${ends:-?}"
