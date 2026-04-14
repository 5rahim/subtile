FROM emscripten/emsdk:3.1.74

ENV DEBIAN_FRONTEND=noninteractive
ENV EMCC_STRICT=0

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    autoconf \
    automake \
    ca-certificates \
    cmake \
    curl \
    git \
    libtool \
    make \
    meson \
    ninja-build \
    pkg-config \
    python3 \
    xz-utils \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace

ENTRYPOINT ["/workspace/native/build/build-wasm.sh"]
