const isolationHeaders = {
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Opener-Policy": "same-origin",
};

const typeScriptRule = {
  test: /\.tsx?$/,
  exclude: /node_modules/,
  loader: "builtin:swc-loader",
  options: {
    jsc: {
      parser: {
        syntax: "typescript",
        tsx: true,
      },
      transform: {
        react: {
          runtime: "automatic",
        },
      },
      target: "es2022",
    },
  },
  type: "javascript/auto",
};

const cssRule = {
  test: /\.css$/,
  type: "css",
};

const resolve = {
  extensions: [".tsx", ".ts", ".js"],
};

export { cssRule, isolationHeaders, resolve, typeScriptRule };
