import { fileURLToPath } from "node:url";
import { rspack } from "@rspack/core";
import { resolve, typeScriptRule } from "./rspack.shared.config.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));

// Hosts copy the worker file by itself, so each file is built alone and has no shared chunk.
const entries = [
  ["subtile", "./src/index.ts"],
  ["subtile-worker", "./src/worker/render-worker.ts"],
];

export default entries.map(([name, entry], index) => ({
  name,
  dependencies: entries.slice(0, index).map(([previous]) => previous),
  mode: "production",
  context: root,
  entry: { [name]: entry },
  experiments: {
    outputModule: true,
  },
  output: {
    path: fileURLToPath(new URL("./dist", import.meta.url)),
    filename: "[name].js",
    clean: index === 0,
    module: true,
    library: {
      type: "modern-module",
    },
  },
  devtool: "source-map",
  module: {
    rules: [typeScriptRule],
    parser: { javascript: { importMeta: false } },
  },
  optimization: {
    minimize: true,
    // Apps that bundle Subtile must leave its runtime WASM loader import alone, so the
    // webpackIgnore and @vite-ignore comments have to survive minification.
    minimizer: [
      new rspack.SwcJsMinimizerRspackPlugin({
        extractComments: false,
        minimizerOptions: { format: { comments: "all" } },
      }),
    ],
  },
  resolve,
}));
