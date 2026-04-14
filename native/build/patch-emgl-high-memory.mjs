#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";

const [, , loaderPath] = process.argv;

if (!loaderPath) {
  console.error("usage: patch-emgl-high-memory.mjs <emscripten-loader.js>");
  process.exit(2);
}

const textureUploadPattern = /(?:tex(?:Sub)?Image[23]D|compressedTex(?:Sub)?Image[23]D)/;
const signedShiftPattern = />>(?!=)/g;
const original = readFileSync(loaderPath, "utf8");
const lines = original.split("\n");
let patchedCount = 0;

const patched = lines
  .map((line) => {
    if (!textureUploadPattern.test(line) || !signedShiftPattern.test(line)) {
      return line;
    }

    patchedCount += 1;
    return line.replace(signedShiftPattern, ">>>");
  })
  .join("\n");

const unsafeLine = patched
  .split("\n")
  .find((line) => textureUploadPattern.test(line) && signedShiftPattern.test(line));

if (unsafeLine) {
  console.error(`unsafe signed shift remains in generated WebGL upload binding: ${unsafeLine}`);
  process.exit(1);
}

if (patched !== original) {
  writeFileSync(loaderPath, patched);
}

console.log(`high-memory WebGL shift check passed (${patchedCount} patched lines)`);
