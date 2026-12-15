import { createSandbox } from "wasmsandbox";
import { CompilerClient } from "wasmsandbox/client";

// The SDK and the import name belong to this application, not to the runner.
export const sandbox = createSandbox({ hostModule: "secretary" });
export const prepareModule = sandbox.prepare;
export const compilerForBot = (socket: string) => new CompilerClient(socket, { abi: "secretary/1" });
