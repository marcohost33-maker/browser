#!/usr/bin/env bash
# Become another program, without the descriptors with these numbers:
#   without-descriptors.sh 142 145 -- program argument…
# bash, because other shells take only one digit for a descriptor.
set -eu
while [ "$1" != -- ]; do
  number=$1
  exec {number}>&-
  shift
done
shift
exec "$@"
