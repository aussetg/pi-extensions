import type { AgentExecutorDescriptor, AgentToolDescriptor } from "./executor.js";
import { sdkSemanticToolDescriptors } from "./sdk-semantic-tool-descriptors.js";

/** Schema hashes of the bundled Pi SDK's built-in tools. The build and
 * `tests/sdk-descriptor.test.ts` refuse a bump that changes one. */
const SDK_BUILTIN_TOOLS: readonly AgentToolDescriptor[] = Object.freeze([
  ["read", "5fad0fa7493528bc4284f5c447781325f67099f5fc018206efdc461d33962e85", false],
  ["bash", "854beb37435894c8f97dcad8d4610c0ea1458b57a6a8d4bb5b0ea435cdaa5893", true],
  ["grep", "1719e16b7adf706f60c917518c56a1aff9dfd765ed2041895287f0eee07dfa47", false],
  ["find", "de399f2b4b2fc8a8b3ab87c0f9dba39d882b9c2085153c23ee32fef53c48efba", false],
  ["ls", "e51884a69b5d7a6a7fe09eda2fe922a38dea8f315af2cc91120d52697f6ab035", false],
  ["edit", "394741d0cb4c9a6fe96d3275897405c8b13a1c7ff712426a942c10d484993fa1", true],
  ["write", "7e51d1de0f2ccb5fe8de82d51ee3a1d9065e3c4f7c53497ce12f283d6f2f5aa0", true],
].map(([name, schemaHash, mutatesWorkspace]) => ({
  name,
  schemaHash,
  mutatesWorkspace,
  usesMediatedNetwork: false,
} as AgentToolDescriptor)));

/** Exact primary-session view of the physical SDK worker's authority. */
export function sdkAgentWorkerDescriptor(): AgentExecutorDescriptor {
  const toolCatalog: AgentToolDescriptor[] = [
    ...structuredClone(SDK_BUILTIN_TOOLS),
    ...sdkSemanticToolDescriptors(),
  ];
  return {
    id: "pi-sdk-worker",
    capabilities: {
      persistentSessions: true,
      proposalWorkspace: true,
      mediatedNetwork: true,
      liveProgress: false,
      artifactPublication: true,
    },
    toolCatalog,
  };
}
