// A cutoff can reserve Agent's steering batch without changing the public loop config.
import type { AgentLoopConfig, AgentMessage } from "./types.ts";

export const reserveSteering = new WeakMap<
	NonNullable<AgentLoopConfig["getSteeringMessages"]>,
	() => () => AgentMessage[]
>();
