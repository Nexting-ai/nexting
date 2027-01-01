FROM ubuntu:24.04@sha256:008173c23f95b170204355c12626cb5a965d779a7e1283b09e9cffbb1bf33ca3 AS builder
ENV DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8 DEPOT_TOOLS_UPDATE=0
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl git python3 python3-setuptools ninja-build pkg-config \
    build-essential binutils lsb-release locales rsync sudo unzip xz-utils patch \
    openjdk-17-jdk-headless && rm -rf /var/lib/apt/lists/*
COPY recipe /recipe
COPY product /product
WORKDIR /recipe
# Keep Python bootstrap downloads bounded alongside gclient dependency fetches.
ENV UV_CONCURRENT_DOWNLOADS=3 UV_CONCURRENT_INSTALLS=3
ENV PATH=/recipe/_source/android/depot_tools:${PATH}
# Keep partial dependency downloads and native objects across a retried build.
# Every run revalidates the source pin, DEPS and patches before compiling.
RUN --mount=type=cache,id=nexting-webrtc-144-android,target=/recipe/_source \
    --mount=type=cache,id=nexting-webrtc-144-python,target=/root/.cache \
    python3 /product/remote/WebRTC/android/fetch-source.py && \
    python3 /product/scripts/apply-webrtc-patches.py /recipe/_source/android/webrtc/src && \
    python3 /product/remote/WebRTC/android/build-aar.py

FROM scratch AS artifact
COPY --from=builder /artifacts/ /
