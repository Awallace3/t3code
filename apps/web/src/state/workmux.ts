import { WS_METHODS } from "@t3tools/contracts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";

export const workmuxStatus = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:workmux:status",
  tag: WS_METHODS.workmuxStatus,
  staleTimeMs: 10_000,
  idleTtlMs: 60_000,
});

export const workmuxCapture = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:workmux:capture",
  tag: WS_METHODS.workmuxCapture,
});

export const workmuxPullSession = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:workmux:pullSession",
  tag: WS_METHODS.workmuxPullSession,
});
