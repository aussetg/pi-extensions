import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { WorkflowScriptError } from "../runtime/errors.js";
import { stableHash } from "../utils/hashes.js";
import { WORKFLOW_MODULE } from "./workflow-language.js";

const DEFAULT_API_PATH = fileURLToPath(new URL("../../workflow-api.d.ts", import.meta.url));
const TYPESCRIPT_LIBRARY = /^lib(?:\.[a-z0-9]+)*\.d\.ts$/u;
let releaseTypeScriptLibraries:
  | ReadonlyMap<string, string>
  | undefined;

export interface WorkflowTypecheckOptions {
  fileName: string;
  apiPath?: string;
}

export interface WorkflowTypecheckSource {
  fileName: string;
  source: string;
}

export interface WorkflowTypecheckBatchOptions {
  apiPath?: string;
  /** Exact API bytes already read and hashed by registry discovery. */
  apiSource?: string;
}

export interface WorkflowTypecheckResult {
  fileName: string;
  error?: WorkflowScriptError;
}

/** Content identity for the exact runtime compiler and options. */
export const WORKFLOW_TYPECHECK_IDENTITY = stableHash({
  revision: 2,
  typescriptVersion: ts.version,
  compilerOptions: runtimeCompilerOptions(),
});

export function workflowTypecheckApiPath(apiPath?: string): string {
  return path.resolve(apiPath ?? DEFAULT_API_PATH);
}

/** Inspect syntax that Node's strip-only pass deliberately erases, especially type-only imports. */
export function validateWorkflowTypeScriptEnvelope(source: string, fileName: string): void {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const imports = file.statements.filter(ts.isImportDeclaration);
  const importEquals = file.statements.find(ts.isImportEqualsDeclaration);
  if (importEquals) throw nodeError(file, importEquals, "Import-equals declarations are unavailable");
  if (imports.length !== 1) {
    throw nodeError(
      file,
      imports[1] ?? imports[0] ?? file,
      `A workflow requires exactly one import from ${JSON.stringify(WORKFLOW_MODULE)}`,
    );
  }
  const declaration = imports[0]!;
  if (!ts.isStringLiteral(declaration.moduleSpecifier)
    || declaration.moduleSpecifier.text !== WORKFLOW_MODULE) {
    throw nodeError(
      file,
      declaration.moduleSpecifier,
      `Workflow imports are restricted to ${JSON.stringify(WORKFLOW_MODULE)}`,
    );
  }
  if (declaration.importClause?.name
    || (declaration.importClause?.namedBindings && !ts.isNamedImports(declaration.importClause.namedBindings))) {
    throw nodeError(file, declaration, "The virtual workflow module permits named imports only");
  }
  if (file.referencedFiles.length || file.typeReferenceDirectives.length || file.libReferenceDirectives.length) {
    throw new WorkflowScriptError("TypeScript reference directives are unavailable", { line: 1, column: 1 });
  }
  validateErasedTypeScriptDependencies(file);
  for (const statement of file.statements) {
    if (statement === declaration) continue;
    if (ts.isExportDeclaration(statement)) {
      throw nodeError(file, statement, "Named workflow exports are unavailable");
    }
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    if (modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
      && !ts.isExportAssignment(statement)) {
      throw nodeError(file, statement, "Only the default workflow definition may be exported");
    }
  }
}

function validateErasedTypeScriptDependencies(file: ts.SourceFile): void {
  const visit = (node: ts.Node): void => {
    if (ts.isModuleDeclaration(node)) {
      throw nodeError(file, node, "Module and namespace declarations are unavailable");
    }
    if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      if (!ts.isLiteralTypeNode(argument)
        || !ts.isStringLiteral(argument.literal)
        || argument.literal.text !== WORKFLOW_MODULE) {
        throw nodeError(
          file,
          node,
          `Type imports are restricted to ${JSON.stringify(WORKFLOW_MODULE)}`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(file, visit);
}

/** Strictly typecheck one original `.flow.ts` module against the pinned virtual API. */
export function typecheckWorkflowSource(
  source: string,
  options: WorkflowTypecheckOptions,
): void {
  const [result] = typecheckWorkflowSources(
    [{ source, fileName: options.fileName }],
    options.apiPath ? { apiPath: options.apiPath } : {},
  );
  if (result?.error) throw result.error;
}

/** Strictly typecheck many original `.flow.ts` modules in one TypeScript program. */
export function typecheckWorkflowSources(
  inputs: readonly WorkflowTypecheckSource[],
  options: WorkflowTypecheckBatchOptions = {},
): WorkflowTypecheckResult[] {
  if (inputs.length === 0) return [];
  const apiPath = workflowTypecheckApiPath(options.apiPath);
  const apiKey = canonicalFileName(apiPath);
  const sources = new Map<string, { fileName: string; source: string }>();
  for (const input of inputs) {
    const fileName = path.resolve(input.fileName);
    const key = canonicalFileName(fileName);
    if (key === apiKey) throw new Error("Workflow source path collides with the public API declaration");
    if (sources.has(key)) throw new Error(`Duplicate workflow typecheck source ${fileName}`);
    sources.set(key, { fileName, source: input.source });
  }
  const compilerOptions = runtimeCompilerOptions();
  const host = ts.createCompilerHost(compilerOptions, true);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  const originalReadFile = host.readFile.bind(host);
  const originalFileExists = host.fileExists.bind(host);

  host.fileExists = (candidate): boolean => {
    const key = canonicalFileName(candidate);
    return sources.has(key)
      || (options.apiSource !== undefined && key === apiKey)
      || bundledTypeScriptLibrary(candidate) !== undefined
      || originalFileExists(candidate);
  };
  host.readFile = (candidate): string | undefined => {
    const key = canonicalFileName(candidate);
    if (options.apiSource !== undefined && key === apiKey) return options.apiSource;
    const source = sources.get(key);
    return source
      ? source.source
      : bundledTypeScriptLibrary(candidate) ?? originalReadFile(candidate);
  };
  host.getSourceFile = (candidate, languageVersion, onError, shouldCreateNewSourceFile) => {
    const key = canonicalFileName(candidate);
    if (options.apiSource !== undefined && key === apiKey) {
      return ts.createSourceFile(apiPath, options.apiSource, languageVersion, true, ts.ScriptKind.TS);
    }
    const source = sources.get(key);
    if (source) {
      return ts.createSourceFile(source.fileName, source.source, languageVersion, true, ts.ScriptKind.TS);
    }
    const library = bundledTypeScriptLibrary(candidate);
    if (library !== undefined) {
      return ts.createSourceFile(
        candidate,
        library,
        languageVersion,
        true,
        ts.ScriptKind.TS,
      );
    }
    return originalGetSourceFile(candidate, languageVersion, onError, shouldCreateNewSourceFile);
  };

  const program = ts.createProgram({
    rootNames: [apiPath, ...[...sources.values()].map(source => source.fileName)],
    options: compilerOptions,
    host,
  });
  const errors = ts.getPreEmitDiagnostics(program)
    .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
    .sort(compareDiagnostics);
  const shared = errors.filter(diagnostic =>
    !diagnostic.file || !sources.has(canonicalFileName(diagnostic.file.fileName)));
  return [...sources.entries()].map(([key, source]) => {
    const error = [...shared, ...errors.filter(diagnostic =>
      diagnostic.file && canonicalFileName(diagnostic.file.fileName) === key)]
      .sort(compareDiagnostics)[0];
    return {
      fileName: source.fileName,
      ...(error ? { error: diagnosticError(error) } : {}),
    };
  });
}

function bundledTypeScriptLibrary(candidate: string): string | undefined {
  const name = path.basename(candidate);
  if (!TYPESCRIPT_LIBRARY.test(name)) return undefined;
  const releaseRoot = process.env.PI_WORKFLOW_RELEASE_ROOT;
  const releaseHash = process.env.PI_WORKFLOW_RELEASE_HASH;
  if (
    !releaseRoot
    || !releaseHash
    || !/^sha256:[a-f0-9]{64}$/u.test(releaseHash)
    || !path.isAbsolute(releaseRoot)
    || path.resolve(releaseRoot) !== releaseRoot
    || path.basename(releaseRoot) !== releaseHash.slice(7)
  ) {
    return undefined;
  }
  if (!releaseTypeScriptLibraries) {
    const target = path.join(
      releaseRoot,
      "runtime",
      "typescript-libs.json",
    );
    const status = fs.lstatSync(target);
    if (
      !status.isFile()
      || status.isSymbolicLink()
      || status.nlink !== 1
      || status.uid !== 0
      || status.gid !== 0
      || status.size < 2
      || status.size > 8 * 1024 * 1024
      || (status.mode & 0o022) !== 0
    ) {
      throw new Error("Bundled TypeScript libraries are unsafe");
    }
    const parsed = JSON.parse(fs.readFileSync(target, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Bundled TypeScript library catalog is invalid");
    }
    const value = parsed as Record<string, unknown>;
    if (
      Object.keys(value).sort().join(",")
        !== "catalogHash,files,format,formatVersion,typescriptVersion"
      || value.format !== "pi-workflow-typescript-libraries"
      || value.formatVersion !== 1
      || value.typescriptVersion !== ts.version
      || !Array.isArray(value.files)
      || value.files.length < 100
      || value.files.length > 128
      || typeof value.catalogHash !== "string"
      || !/^sha256:[a-f0-9]{64}$/u.test(value.catalogHash)
    ) {
      throw new Error("Bundled TypeScript library catalog changed shape");
    }
    const libraries = new Map<string, string>();
    for (const entry of value.files) {
      if (
        !entry
        || typeof entry !== "object"
        || Array.isArray(entry)
        || Object.keys(entry).sort().join(",") !== "name,source"
      ) {
        throw new Error("Bundled TypeScript library entry is invalid");
      }
      const library = entry as Record<string, unknown>;
      if (
        typeof library.name !== "string"
        || !TYPESCRIPT_LIBRARY.test(library.name)
        || typeof library.source !== "string"
        || Buffer.byteLength(library.source) > 3 * 1024 * 1024
        || libraries.has(library.name)
      ) {
        throw new Error("Bundled TypeScript library entry changed identity");
      }
      libraries.set(library.name, library.source);
    }
    const body = {
      format: value.format,
      formatVersion: value.formatVersion,
      typescriptVersion: value.typescriptVersion,
      files: value.files,
    };
    if (stableHash(body) !== value.catalogHash) {
      throw new Error("Bundled TypeScript library catalog hash changed");
    }
    releaseTypeScriptLibraries = libraries;
  }
  return releaseTypeScriptLibraries.get(name);
}

function runtimeCompilerOptions(): ts.CompilerOptions {
  return {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    // Runtime checks workflow consumers; pinned declaration integrity is covered by the
    // strict development and conformance typechecks.
    skipLibCheck: true,
    noEmit: true,
    noErrorTruncation: true,
    types: [],
  };
}

function diagnosticError(diagnostic: ts.Diagnostic): WorkflowScriptError {
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
  if (diagnostic.file && diagnostic.start !== undefined) {
    const location = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
    return new WorkflowScriptError(`TypeScript TS${diagnostic.code}: ${message}`, {
      line: location.line + 1,
      column: location.character + 1,
    });
  }
  return new WorkflowScriptError(`TypeScript TS${diagnostic.code}: ${message}`);
}

function compareDiagnostics(left: ts.Diagnostic, right: ts.Diagnostic): number {
  const leftFile = left.file?.fileName ?? "";
  const rightFile = right.file?.fileName ?? "";
  return leftFile.localeCompare(rightFile)
    || (left.start ?? -1) - (right.start ?? -1)
    || left.code - right.code;
}

function canonicalFileName(fileName: string): string {
  return path.resolve(fileName);
}

function nodeError(file: ts.SourceFile, node: ts.Node, message: string): WorkflowScriptError {
  const position = file.getLineAndCharacterOfPosition(node.getStart(file));
  return new WorkflowScriptError(message, { line: position.line + 1, column: position.character + 1 });
}
