# A bare Ubuntu, then the first code block of a repository's README, as it stands there.
# `mise run test:fresh -- --repo <checkout>` builds this. git and jj are absent on purpose: the block must bring them.
FROM ubuntu:26.04
# What the README asks of a machine: curl, and a person who may install with sudo. Not root: a test that takes a permission away means nothing to root.
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl ca-certificates sudo > /dev/null \
 && useradd --create-home --shell /bin/bash person \
 && echo 'person ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/person
COPY origin.git /origin.git
COPY start.sh /start.sh
ARG URL
ARG NAME
ARG TASK
# The address of GitHub leads to the seed, so the block runs unchanged and no sign-in is needed. A sign-in stays unproven.
ENV GIT_CONFIG_COUNT=2 \
  GIT_CONFIG_KEY_0=url.file:///origin.git.insteadOf GIT_CONFIG_VALUE_0=$URL \
  GIT_CONFIG_KEY_1=safe.directory GIT_CONFIG_VALUE_1=* \
  MISE_YES=1
USER person
ENV USER=person
WORKDIR /home/person
RUN bash -e /start.sh
RUN export PATH="$HOME/.local/bin:$PATH" && cd ~/Workspace/$NAME && mise trust -q && mise run $TASK
