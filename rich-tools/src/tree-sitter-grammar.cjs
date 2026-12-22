// Loads a tree-sitter grammar's native binding synchronously (shell analysis
// uses tree-sitter-bash).
//
// Grammar entry points vary: CommonJS, ES modules with top-level await that
// require() cannot load, or an extensionless `main` that Pi's Bun resolver
// does not follow. Each only hands the package root to node-gyp-build, so this
// does the same.
const path = require("node:path");
const nodeGypBuild = require("node-gyp-build");

function loadGrammar(packageName, exportName) {
  const root = path.dirname(require.resolve(`${packageName}/package.json`));
  const binding = nodeGypBuild(root);
  const language = exportName ? binding[exportName] : binding;
  if (!language) throw new Error(`missing tree-sitter grammar: ${packageName}${exportName ? `.${exportName}` : ""}`);
  return language;
}

module.exports = { loadGrammar };
