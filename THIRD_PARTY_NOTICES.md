# Third-Party Notices

The compiled WebAssembly artifacts in `native/artifacts/` statically link the following third-party native C libraries, built from pinned source archives listed in `native/build/versions.sh`.

## libass (0.17.5, with Subtile patches in `native/patches/`)
- Source: https://github.com/libass/libass
- License: ISC
- Notice: Copyright (C) 2006-2026 libass contributors. Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

## FreeType (2.15.0, with Subtile patches in `native/patches/`)
- Source: https://download.savannah.gnu.org/releases/freetype/
- License: FreeType License (FTL) or GPL-2.0-or-later (used under FTL)
- Notice: Portions of this software are copyright (c) 1996-2002, 2006 The FreeType Project (www.freetype.org). All rights reserved.

## HarfBuzz (15.2.0, with Subtile patches in `native/patches/`)
- Source: https://github.com/harfbuzz/harfbuzz
- License: Old MIT (HarfBuzz License)
- Notice: Copyright (c) 2010-2022 Google, Inc.; 2015-2020 Ebrahim Byagowi; 2019, 2020 Facebook, Inc.; 2012, 2015 Mozilla Foundation; 2011 Codethink Limited; 2008, 2010 Nokia Corporation and/or its subsidiary(-ies); 2009 Keith Stribley; 2011 Martin Hosken and SIL International.

## FriBidi (1.0.18)
- Source: https://github.com/fribidi/fribidi
- License: LGPL-2.1-or-later
- Notice: Copyright (C) 1991, 1999 Free Software Foundation, Inc. and FriBidi contributors. Source archives and build scripts are provided in `native/` so users may rebuild or relink FriBidi against the WebAssembly artifacts.

## Brotli (1.2.1)
- Source: https://github.com/google/brotli
- License: MIT
- Notice: Copyright (c) 2009, 2010, 2013-2016 by the Brotli Authors.

## Emscripten Runtime (7.0.5)
- Source: https://github.com/emscripten-core/emscripten
- License: MIT / University of Illinois/NCSA Open Source License (including musl libc and emmalloc under MIT)
- Notice: Statically linked runtime support emitted by `emcc`/`em++` when compiling `native/artifacts/*.wasm` and `native/artifacts/*.js`.
