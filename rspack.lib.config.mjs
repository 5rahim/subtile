import { fileURLToPath } from "node:url";
import { resolve, typeScriptRule } from "./rspack.shared.config.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));

export default {
  mode: "production",
  context: root,
  entry: {
    subtile: "./src/index.ts",
    "subtile-worker": "./src/worker/render-worker.ts",
  },
  experiments: {
    outputModule: true,
  },
  output: {
    path: fileURLToPath(new URL("./dist", import.meta.url)),
    filename: "[name].js",
    clean: true,
    module: true,
    library: {
      type: "module",
    },
  },
  devtool: "source-map",
  module: {
    rules: [typeScriptRule],
  },
  optimization: {
    minimize: true,
  },
  resolve,
};
