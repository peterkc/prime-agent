import { beforeAll } from "vitest";
import { ensureKernelPython } from "../../src/core/kernel/bootstrap.js";

// Cold bootstrap took 9.39 s locally. Allow a one-time install plus time waiting for
// the bootstrap lock, but fail if provisioning hangs.
export const KERNEL_BOOTSTRAP_TIMEOUT_MS = 120_000;

export function useKernelPython(ensure = ensureKernelPython): () => string {
	let python: string;
	beforeAll(async () => {
		python = await ensure();
	}, KERNEL_BOOTSTRAP_TIMEOUT_MS);
	return () => python;
}
