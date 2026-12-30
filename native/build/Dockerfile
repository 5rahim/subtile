FROM emscripten/emsdk:6.0.12

ENV DEBIAN_FRONTEND=noninteractive
ENV EMCC_STRICT=0

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    autoconf \
    automake \
    autopoint \
    ca-certificates \
    cmake \
    curl \
    dos2unix \
    gettext \
    git \
    gperf \
    libtool \
    m4 \
    make \
    meson \
    ninja-build \
    pkg-config \
    python3 \
    ragel \
    xz-utils \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace

ENTRYPOINT ["/workspace/native/build/build-wasm.sh"]
