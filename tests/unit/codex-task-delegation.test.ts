import {expect,it} from "vitest";
import {observeNativeTaskPolicy,policyForTurn} from "../../src/backends/codex/task-delegation.js";

it("requires a native unrestricted policy and never broadens requested overrides",()=>{
  const direct=observeNativeTaskPolicy({sandbox:{type:"dangerFullAccess"},approvalPolicy:"never",cwd:"/repo"});
  expect(direct.mode).toBe("direct");
  expect(policyForTurn(direct,undefined).mode).toBe("direct");
  expect(policyForTurn(direct,{cwd:"/repo",sandboxMode:"danger-full-access",approvalPolicy:"never"}).mode).toBe("direct");
  expect(policyForTurn(direct,{cwd:"/other"}).mode).toBe("unverified");
  expect(policyForTurn(direct,{sandboxMode:"read-only"}).mode).toBe("native_controlled");
  expect(policyForTurn(direct,{approvalPolicy:"on-request"}).mode).toBe("native_controlled");
  const restricted=observeNativeTaskPolicy({sandbox:{type:"workspaceWrite"},approvalPolicy:"never",cwd:"/repo"});
  expect(restricted.mode).toBe("native_controlled");
  expect(policyForTurn(restricted,{sandboxMode:"danger-full-access",approvalPolicy:"never"}).mode).toBe("unverified");
  expect(policyForTurn(undefined,{sandboxMode:"danger-full-access",approvalPolicy:"never"}).mode).toBe("unverified");
  expect(observeNativeTaskPolicy({sandbox:{type:"dangerFullAccess"},approvalPolicy:"on-request",cwd:"/repo"}).mode).toBe("native_controlled");
  expect(observeNativeTaskPolicy({sandbox:{type:"dangerFullAccess"},approvalPolicy:"never"}).mode).toBe("unverified");
  expect(observeNativeTaskPolicy({}).mode).toBe("unverified");
});
