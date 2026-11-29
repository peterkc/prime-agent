// Cold bootstrap took 9.39 s locally. Allow a one-time install plus time waiting for
// the bootstrap lock, but fail if provisioning hangs.
export const KERNEL_BOOTSTRAP_TIMEOUT_MS = 120_000;
